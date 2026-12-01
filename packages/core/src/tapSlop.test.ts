import { assert, test } from "vitest";
import { MOUSE_TAP_SLOP_PX, TOUCH_TAP_SLOP_PX, tapSlopPx } from "./tapSlop";

test("a mouse keeps the tight slop", () => {
  assert.equal(tapSlopPx("mouse"), MOUSE_TAP_SLOP_PX);
  assert.equal(MOUSE_TAP_SLOP_PX, 5);
});

test("touch and pen get the wider slop", () => {
  assert.equal(tapSlopPx("touch"), TOUCH_TAP_SLOP_PX);
  assert.equal(tapSlopPx("pen"), TOUCH_TAP_SLOP_PX);
  assert.isAbove(TOUCH_TAP_SLOP_PX, MOUSE_TAP_SLOP_PX);
});

test("an unknown pointer type behaves like a mouse", () => {
  assert.equal(tapSlopPx(""), MOUSE_TAP_SLOP_PX);
  assert.equal(tapSlopPx("eraser"), MOUSE_TAP_SLOP_PX);
});
