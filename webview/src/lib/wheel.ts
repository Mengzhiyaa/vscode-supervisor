/** Chromium can supply an already-horizontal delta, especially on macOS. */
export function shiftWheelToHorizontal(event: WheelEvent): boolean {
    return (
        event.shiftKey &&
        !navigator.platform.toLowerCase().includes('mac') &&
        Math.abs(event.deltaY) >= Math.abs(event.deltaX)
    );
}
