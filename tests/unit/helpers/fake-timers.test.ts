import { expect, test } from 'bun:test';
import { isFakeTimersActive, withFakeTimers } from '../../helpers/fake-timers';

const start = 1_700_000_000_000;

test('advances time and runs timer continuations at the deadline, not before', () => withFakeTimers(async clock => {
  let fired = false;
  setTimeout(() => { void Promise.resolve().then(() => { fired = true; }); }, 5);
  await clock.flush();
  expect(Date.now()).toBe(start);
  expect(fired).toBe(false);
  await clock.advance(4);
  expect(clock.now()).toBe(start + 4);
  expect(fired).toBe(false);
  await clock.advance(1);
  expect(clock.now()).toBe(start + 5);
  expect(fired).toBe(true);
}, start));

test('setting system time does not dispatch pending timers', () => withFakeTimers(async clock => {
  let fired = false;
  setTimeout(() => { fired = true; }, 5);
  clock.set(start + 6);
  await clock.flush();
  expect(Date.now()).toBe(start + 6);
  expect(fired).toBe(false);
  await clock.advance(5);
  expect(fired).toBe(true);
}, start));

test('a failed callback restores real time and discards outstanding timers', async () => {
  const failure = new Error('callback failed');
  let fired = false;
  const result = await withFakeTimers(() => {
    setTimeout(() => { fired = true; }, 1);
    throw failure;
  }).catch(error => error);
  expect(result).toBe(failure);
  expect(isFakeTimersActive()).toBe(false);
  await withFakeTimers(clock => clock.advance(1));
  expect(fired).toBe(false);
});
