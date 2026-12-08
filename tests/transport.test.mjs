import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const { AttemptSelectionCoordinator, SelectionAmbiguousError } = await import('../src/transport.ts')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeConnection(name, calls, behavior) {
  return {
    async select() {
      calls.push(name)
      if (behavior) return behavior()
    }
  }
}

test('attempt selections serialize and a selected winner blocks sibling selection', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const firstGate = deferred()
  const first = coordinator.select(fakeConnection('first', calls, () => firstGate.promise), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(calls, ['first'])
  firstGate.resolve()
  await first
  await assert.rejects(second, /cancelled after a sibling won/)
  assert.deepEqual(calls, ['first'], 'the sibling never transmits select-attempt')
})

test('an unambiguous selection rejection allows the next handshaked sibling', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const first = coordinator.select(fakeConnection('first', calls, () => Promise.reject(new Error('selection rejected'))), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await assert.rejects(first, /selection rejected/)
  await second
  assert.deepEqual(calls, ['first', 'second'])
})

test('an ambiguous selection blocks every queued sibling in that connect intent', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const first = coordinator.select(fakeConnection('first', calls, () => Promise.reject(new SelectionAmbiguousError())), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await assert.rejects(first, SelectionAmbiguousError)
  await assert.rejects(second, /cancelled after a sibling won/)
  assert.deepEqual(calls, ['first'], 'no sibling selection is sent under an ambiguous client session')
})
