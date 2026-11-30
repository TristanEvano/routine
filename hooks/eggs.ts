// Two easter eggs, each a toast at most once a day across sessions (pure: no $, tested on its own).

export const COFFEE_TEXT = "Ce serait pas l'heure d'un café ☕?"
export const VIBE_TEXT = 'Alors ça vibe 🤙?'

// The coffee toast: from 10:30 local time, for five minutes (the tick runs every 15 s, the pane shown or not).
export function isCoffeeTime(now: number): boolean {
  const date = new Date(now)
  return date.getHours() === 10 && date.getMinutes() >= 30 && date.getMinutes() < 35
}

// The vibe toast: a chance at each tick (every 15 s), so about once in an 8-hour day (1 920 ticks).
export const VIBE_CHANCE = 1 / 2000

export function isVibeRoll(random: number): boolean {
  return random < VIBE_CHANCE
}
