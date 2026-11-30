import { expect, test } from 'claude-code/testing'

import { isCoffeeTime, isVibeRoll, VIBE_CHANCE } from '../hooks/eggs'

const at = (hours: number, minutes: number) => new Date(2026, 10, 27, hours, minutes).getTime()

test('coffee time: from 10:30 local time, for five minutes', () => {
  expect(isCoffeeTime(at(10, 29))).toBe(false)
  expect(isCoffeeTime(at(10, 30))).toBe(true)
  expect(isCoffeeTime(at(10, 34))).toBe(true)
  expect(isCoffeeTime(at(10, 35))).toBe(false)
  expect(isCoffeeTime(at(22, 30))).toBe(false)
})

test('vibe: a roll under the chance wins', () => {
  expect(isVibeRoll(0)).toBe(true)
  expect(isVibeRoll(VIBE_CHANCE - 0.001)).toBe(true)
  expect(isVibeRoll(VIBE_CHANCE)).toBe(false)
  expect(isVibeRoll(0.5)).toBe(false)
})
