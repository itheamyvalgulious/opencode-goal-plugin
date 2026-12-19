// SPDX-FileCopyrightText: 2026 ItheaValgulious
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Native `parentID` descendant tracking tests.
 *
 * The plugin must discover a goal session's subagent tree purely through
 * OpenCode's native session relation — `session.created` events, session.get
 * parentID, and paged session.list({ parentID }) — with no MeshRpc /
 * extended-subagent coupling. Settles and verification are deferred while a
 * descendant runs, and the reviewer subtree is never treated as executor
 * subagents.
 *
 * Run with: npm test   (node --test, Node >= 22.18 type stripping)
 */

import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../index.ts"

const LOCATION = { directory: "/tmp/goal-native-descendants", workspaceID: "test" }
const GOAL = "ses_goal"
const MODEL = { providerID: "test", id: "test-model" }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3000, label = "condition") {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  assert.fail(`timed out waiting for ${label}`)
}

function goalRecord(overrides = {}) {
  const now = Date.now()
  return {
    sessionID: GOAL,
    status: "activated",
    phase: "working",
    impl: "implement the feature",
    accept: "the feature works and is verified",
    progress: null,
    progressAt: null,
    turns: 1,
    stops: 0,
    verifications: 0,
    verifyFailures: 0,
    gateRejections: 0,
    verifyErrors: 0,
    promptFailures: 0,
    execFailures: 0,
    reviewerSessionID: null,
    verifyStage: null,
    verifyClaim: null,
    verifierStartedAt: null,
    verifyBaseline: null,
    verifyModel: null,
    verifyModelSource: null,
    lastVerifyAt: null,
    kickoffSentAt: now,
    lastFeedback: null,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    closeReason: null,
    ...overrides,
  }
}

function makeHarness() {
  const storage = new Map()
  const eventQueue = []
  const eventWaiters = []
  const sessions = new Map()
  const sessionMessages = new Map()
  const busy = new Set()
  const busyWaiters = new Map()
  const createCalls = []
  const promptCalls = []
  const syntheticCalls = []
  const listCalls = []
  /** parentID -> child ids returned by session.list (order preserved). */
  const children = new Map()
  let seq = 0

  const addSession = (id, { parentID = null, location = LOCATION } = {}) => {
    sessions.set(id, { id, parentID, location, model: MODEL })
    if (!sessionMessages.has(id)) sessionMessages.set(id, [])
    return sessions.get(id)
  }

  const markBusy = (id) => {
    busy.add(id)
  }

  const markIdle = (id) => {
    busy.delete(id)
    const waiters = busyWaiters.get(id)
    if (waiters) {
      busyWaiters.delete(id)
      for (const resolve of waiters) resolve({})
    }
  }

  const session = {
    async create(input) {
      createCalls.push(input ?? {})
      const id = `ses_${++seq}`
      addSession(id, { parentID: input?.parentID ?? null })
      return { id, title: input?.title, agent: input?.agent, model: input?.model, parentID: input?.parentID }
    },
    async get(input) {
      const info = sessions.get(input?.sessionID)
      if (!info) throw { type: "session.not_found", message: "no such session" }
      return info
    },
    async list(input = {}) {
      listCalls.push({ parentID: input?.parentID, cursor: input?.cursor })
      const all = children.get(input?.parentID) ?? []
      const limit = typeof input?.limit === "number" ? input.limit : 100
      const start = input?.cursor ? Number(input.cursor) : 0
      const slice = all.slice(start, start + limit)
      const nextIndex = start + limit
      return {
        data: slice.map((id) => ({ id })),
        ...(nextIndex < all.length ? { cursor: { next: String(nextIndex) } } : {}),
      }
    },
    async prompt(input) {
      promptCalls.push(input)
      const list = sessionMessages.get(input?.sessionID) ?? []
      list.push({ type: "user", content: [{ type: "text", text: input?.text }] })
      sessionMessages.set(input?.sessionID, list)
      return {}
    },
    async synthetic(input) {
      syntheticCalls.push(input)
      return {}
    },
    async generate() {
      return { text: "progress" }
    },
    async interrupt() {
      return {}
    },
    async wait(input) {
      const id = input?.sessionID
      if (!busy.has(id)) return {}
      return new Promise((resolve) => {
        const waiters = busyWaiters.get(id) ?? []
        waiters.push(resolve)
        busyWaiters.set(id, waiters)
      })
    },
    async context(input) {
      return sessionMessages.get(input?.sessionID) ?? []
    },
    hook() {
      return Promise.resolve({ dispose: async () => {} })
    },
  }

  const rpc = () => ({ events: { emit: async () => {} } })
  rpc.register = async () => ({ dispose: async () => {}, events: { emit: async () => {} } })

  const ctx = {
    options: {},
    location: LOCATION,
    storage: {
      async get(key) {
        return storage.get(key)
      },
      async set(key, value) {
        storage.set(key, value)
      },
      async remove(key) {
        storage.delete(key)
      },
    },
    model: {
      async default() {
        return MODEL
      },
    },
    rpc,
    event: {
      subscribe({ signal } = {}) {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (signal?.aborted) return Promise.resolve({ value: undefined, done: true })
                if (eventQueue.length > 0) {
                  return Promise.resolve({ value: eventQueue.shift(), done: false })
                }
                return new Promise((resolve) => {
                  const onAbort = () => resolve({ value: undefined, done: true })
                  signal?.addEventListener("abort", onAbort, { once: true })
                  eventWaiters.push((item) => {
                    signal?.removeEventListener("abort", onAbort)
                    resolve(item)
                  })
                })
              },
            }
          },
        }
      },
    },
    session,
  }

  const pushEvent = (event) => {
    const waiter = eventWaiters.shift()
    if (waiter) waiter({ value: event, done: false })
    else eventQueue.push(event)
  }

  /** Seeds the registry AFTER setup, so restart recovery stays out of the way. */
  const seedGoal = async (goal) => {
    await storage.set("goals.v2", { goals: [goal], kickoffs: [[GOAL, "kickoff prompt"]] })
  }

  const assistantTail = (text) => {
    sessionMessages.set(GOAL, [
      {
        type: "assistant",
        content: [{ type: "text", text }],
        time: { created: Date.now() - 1000, completed: Date.now() - 1000 },
      },
    ])
  }

  return {
    ctx,
    storage,
    sessions,
    sessionMessages,
    createCalls,
    promptCalls,
    syntheticCalls,
    listCalls,
    children,
    addSession,
    markBusy,
    markIdle,
    pushEvent,
    seedGoal,
    assistantTail,
    goalRecord,
  }
}

const idle = (h, sessionID) =>
  h.pushEvent({ type: "session.status", data: { sessionID, status: { type: "idle" } } })

const created = (h, record) =>
  h.pushEvent({ type: "session.created", data: { info: record } })

const promptsTo = (h, sessionID) => h.promptCalls.filter((call) => call.sessionID === sessionID)

async function setup(h) {
  const cleanup = await plugin.setup(h.ctx)
  h.addSession(GOAL, { parentID: null })
  h.assistantTail("Implemented the feature completely; all acceptance checks pass.")
  await h.seedGoal(h.goalRecord())
  return cleanup
}

test("session.created records native parentID so multi-level descendants defer a settle, and a deep settle resolves the goal ancestor", async () => {
  const h = makeHarness()
  const cleanup = await setup(h)
  try {
    // Only session.created teaches the plugin this tree; session.list returns
    // nothing for the goal, and no settle ever ran for these sessions.
    h.addSession("ses_child", { parentID: GOAL })
    h.addSession("ses_grand", { parentID: "ses_child" })
    created(h, h.sessions.get("ses_child"))
    created(h, h.sessions.get("ses_grand"))
    h.markBusy("ses_grand")

    idle(h, GOAL)

    // The goal's own stop must be deferred: its grandchild is still running.
    await waitFor(
      () => h.listCalls.some((call) => call.parentID === GOAL),
      2000,
      "descendant traversal",
    )
    await sleep(300)
    assert.equal(h.createCalls.length, 0, "no reviewer may be created while a descendant runs")
    assert.equal(h.promptCalls.length, 0, "no continuation/verification prompt while a descendant runs")
    const goal = h.storage.get("goals.v2").goals.find((g) => g.sessionID === GOAL)
    assert.equal(goal.phase, "working", "goal phase stays working")

    // The deep child settles: findGoalAncestor must walk ses_grand -> ses_child
    // -> ses_goal (all learned from session.created) and recheck the goal.
    h.markIdle("ses_grand")
    idle(h, "ses_grand")
    await waitFor(() => h.createCalls.length > 0, 8000, "deferred settle recheck")
    assert.equal(h.createCalls[0].parentID, GOAL, "reviewer is a native child of the goal session")
  } finally {
    await cleanup()
  }
})

test("paged session.list({ parentID }) discovers descendants created before the plugin load", async () => {
  const h = makeHarness()
  const cleanup = await setup(h)
  try {
    // 150 pre-existing children: two pages at limit 100. Nothing about them is
    // known to the plugin except through session.list.
    const ids = []
    for (let i = 0; i < 150; i += 1) {
      const id = `ses_pre_${i}`
      ids.push(id)
      h.addSession(id, { parentID: GOAL })
    }
    h.children.set(GOAL, ids)
    h.markBusy("ses_pre_120") // lives on page 2

    idle(h, GOAL)

    await waitFor(
      () => h.listCalls.some((call) => call.parentID === GOAL && call.cursor !== undefined),
      2000,
      "second session.list page",
    )
    await sleep(300)
    assert.equal(h.createCalls.length, 0, "verification must be deferred by a page-2 descendant")
    assert.equal(promptsTo(h, GOAL).length, 0)
    const goal = h.storage.get("goals.v2").goals.find((g) => g.sessionID === GOAL)
    assert.equal(goal.phase, "working")

    // Once every descendant is idle the settle proceeds and a review starts.
    h.markIdle("ses_pre_120")
    await sleep(1700) // SETTLE_DEBOUNCE_MS
    idle(h, GOAL)
    await waitFor(() => h.createCalls.length > 0, 4000, "reviewer creation after descendants settle")
    assert.equal(h.createCalls[0].parentID, GOAL)
  } finally {
    await cleanup()
  }
})

test("the reviewer session subtree is excluded from running descendants and settle deferral", async () => {
  const h = makeHarness()
  const cleanup = await setup(h)
  try {
    const REVIEWER = "ses_rev"
    h.addSession(REVIEWER, { parentID: GOAL })
    h.addSession("ses_rev_child", { parentID: REVIEWER })
    h.children.set(GOAL, [REVIEWER])
    h.children.set(REVIEWER, ["ses_rev_child"])
    h.markBusy(REVIEWER)
    h.markBusy("ses_rev_child")
    await h.seedGoal(h.goalRecord({ reviewerSessionID: REVIEWER }))

    idle(h, GOAL)

    // A busy reviewer subtree must not defer the executor: the goal's settle
    // starts the review round in the existing reviewer session instead.
    await waitFor(() => promptsTo(h, REVIEWER).length > 0, 3000, "gate prompt to the reviewer")
    assert.equal(h.createCalls.length, 0, "the existing reviewer session is reused, never re-created")
    assert.equal(promptsTo(h, GOAL).length, 0)
  } finally {
    await cleanup()
  }
})

test("a settle is deferred while a native descendant is busy and proceeds once it is idle", async () => {
  const h = makeHarness()
  const cleanup = await setup(h)
  try {
    h.addSession("ses_task", { parentID: GOAL })
    created(h, h.sessions.get("ses_task"))
    h.markBusy("ses_task")

    idle(h, GOAL)
    await waitFor(
      () => h.listCalls.some((call) => call.parentID === GOAL),
      2000,
      "descendant traversal",
    )
    await sleep(300)
    assert.equal(h.createCalls.length, 0, "deferred while the descendant runs")
    assert.equal(h.promptCalls.length, 0)

    h.markIdle("ses_task")
    await sleep(1700) // SETTLE_DEBOUNCE_MS
    idle(h, GOAL)
    await waitFor(() => h.createCalls.length > 0, 4000, "verification after the descendant settled")
    assert.equal(h.createCalls[0].parentID, GOAL)
    assert.match(h.createCalls[0].title, /goal-review/)
  } finally {
    await cleanup()
  }
})
