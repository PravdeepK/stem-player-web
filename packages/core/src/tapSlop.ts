// How far a press can wander, in CSS pixels, and still be a tap rather than a
// drag. A mouse or trackpad barely moves while its button goes down, but a
// fingertip rolls as it lands and lifts, and on a phone 5 px is easily lost to
// that roll alone. Then a double-tap's second press reads as a drag, and a hold
// on a groove's end never gets to solo. 10 px sits between Android's 8 dp touch
// slop and the 10 pt a UIKit long press allows. A pen gets the touch value,
// since the hand holding it wobbles the same way.

export const MOUSE_TAP_SLOP_PX = 5;
export const TOUCH_TAP_SLOP_PX = 10;

/** `pointerType` is PointerEvent.pointerType; anything unknown is treated as a mouse. */
export function tapSlopPx(pointerType: string): number {
  return pointerType === "touch" || pointerType === "pen" ? TOUCH_TAP_SLOP_PX : MOUSE_TAP_SLOP_PX;
}
