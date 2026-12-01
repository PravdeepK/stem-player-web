// Android buzzes the motor through navigator.vibrate. Safari has no vibrate,
// but since iOS 18 a switch control (<input type="checkbox" switch>) plays the
// system haptic tick when it toggles. Clicking its label from script is
// reported to count as long as it happens inside a user gesture (pointerup,
// click, keydown), so a tap from a timer or an animation frame would stay
// silent there. None of that has been checked on a real iPhone yet. Desktop
// Safari and Firefox lack vibrate too and toggle the switch, which has no
// haptic on a desktop. Wherever nothing can be felt, every call quietly does
// nothing, so callers never branch on whether a tap actually happened.

type HapticPattern = "generic" | "level";

// Short enough that a press feels like a tick, not a buzz. The detent runs
// longer so reaching the end of a range feels different from a press. iOS has
// one tick for both.
const VIBRATE_MS: Record<HapticPattern, number> = {
  generic: 10,
  level: 25,
};

let hapticSwitch: { label: HTMLLabelElement; input: HTMLInputElement } | null = null;

function getHapticSwitch() {
  if (hapticSwitch) return hapticSwitch;
  const label = document.createElement("label");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.tabIndex = -1;
  label.setAttribute("aria-hidden", "true");
  // Rendered but off-screen, in case iOS skips the tick for a control that
  // isn't laid out. Fixed, so toggling it can never scroll the page.
  label.style.cssText =
    "position:fixed;top:0;left:-100px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none";
  label.append(input);
  document.body.append(label);
  hapticSwitch = { label, input };
  return hapticSwitch;
}

function tickSwitch() {
  const { label, input } = getHapticSwitch();
  const focused = document.activeElement;
  label.click();
  // Some browsers focus a control whose label was clicked. Hand focus back so
  // a keyboard user's place, and the hidden device buttons, stay put.
  if (document.activeElement === input) {
    input.blur();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

function fire(pattern: HapticPattern) {
  if (typeof navigator === "undefined" || typeof document === "undefined") return;
  if (typeof navigator.vibrate === "function") {
    // Returns false when the page hasn't had a user gesture yet, which is fine to drop.
    navigator.vibrate(VIBRATE_MS[pattern]);
    return;
  }
  tickSwitch();
}

/** A button-press tap: mute, solo. */
export function tap() {
  fire("generic");
}

/** A detent tap: a control arriving at the end of its range. */
export function detent() {
  fire("level");
}

/**
 * Fire a detent only when `next` *arrives* at 0 or 1 from somewhere else, so
 * holding a slider against its endpoint taps once rather than every event.
 */
export function detentOnEndpoint(prev: number, next: number) {
  const atEnd = next <= 0 || next >= 1;
  const wasAtEnd = prev <= 0 || prev >= 1;
  if (atEnd && !wasAtEnd) detent();
}
