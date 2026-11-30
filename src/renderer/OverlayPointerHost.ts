/**
 * OverlayPointerHost
 * Electron replacement for the VS Code CompanionPointerHost. Same idea, different trick:
 * the overlay window is click-through (setIgnoreMouseEvents + forward), so mouse-move events
 * still reach us; when the cursor is over a companion we ask the main process to make the
 * window clickable, and when it leaves (or the companion flies away) we make it click-through
 * again. While a companion is held the window stays interactive and pointer capture keeps
 * pointerup coming even if the cursor leaves the window.
 */
export interface InteractiveCompanion {
  containsPoint(x: number, y: number): boolean;
  pointerDown(x: number, y: number): boolean;
  pointerMove(x: number, y: number): void;
  pointerUp(): void;
  cancelInteraction(): void;
  isGrabbed(): boolean;
}

export interface OverlayHostApi {
  setInteractive(interactive: boolean): void;
  setGrabbed(grabbed: boolean): void;
  openMenu(): void;
  openDashboard?(tab?: string): void;
}

export class OverlayPointerHost {
  private active: InteractiveCompanion | null = null;
  private interactive = false;
  private cursor: { x: number; y: number } | null = null;
  private disposed = false;
  private lyricsMode = false;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly getCompanions: () => readonly InteractiveCompanion[],
    private readonly api: OverlayHostApi,
    private readonly onGrab: (c: InteractiveCompanion) => void,
    private readonly onChange: () => void,
    private readonly isOverBubble?: (x: number, y: number) => boolean,
    private readonly onBubbleClick?: () => void,
  ) {
    window.addEventListener('mousemove', this.onHover, true);
    window.addEventListener('pointermove', this.onMove, true);
    window.addEventListener('pointerdown', this.onDown, true);
    window.addEventListener('pointerup', this.onUp, true);
    window.addEventListener('pointercancel', this.onCancel, true);
    window.addEventListener('mouseup', this.onMouseUp, true);
    this.canvas.addEventListener('lostpointercapture', this.onLostPointerCapture);
    window.addEventListener('contextmenu', this.onContext, true);
    window.addEventListener('blur', this.onBlur);
  }

  public setLyricsMode(enabled: boolean): void {
    this.lyricsMode = enabled;
    if (enabled) {
      this.release();
    } else {
      this.recheck();
    }
  }

  private topmostAt(x: number, y: number): InteractiveCompanion | null {
    if (this.lyricsMode) return null;
    const list = this.getCompanions();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].containsPoint(x, y)) return list[i];
    }
    return null;
  }

  private findNearCompanion(x: number, y: number): { companion: InteractiveCompanion; x: number; y: number } | null {
    if (this.lyricsMode) return null;
    // Check small expanded radii to cover cursor edge interactions
    for (const radius of [3, 6, 10]) {
      for (let i = 0; i < 16; i++) {
        const angle = (Math.PI * 2 * i) / 16;
        const nx = x + Math.cos(angle) * radius;
        const ny = y + Math.sin(angle) * radius;
        const near = this.topmostAt(nx, ny);
        if (near) return { companion: near, x: nx, y: ny };
      }
    }
    return null;
  }

  private topmostNear(x: number, y: number): InteractiveCompanion | null {
    const direct = this.topmostAt(x, y);
    if (direct) return direct;
    return this.findNearCompanion(x, y)?.companion ?? null;
  }

  private setInteractive(on: boolean): void {
    if (on) {
      if (this.leaveTimer !== null) {
        clearTimeout(this.leaveTimer);
        this.leaveTimer = null;
      }
      if (!this.interactive) {
        this.interactive = true;
        this.api.setInteractive(true);
      }
    } else {
      if (!this.interactive) return;
      if (this.leaveTimer !== null) return;
      // 80ms hysteresis to avoid thrashing setIgnoreMouseEvents on rapid cursor jitter/edge crossing
      this.leaveTimer = setTimeout(() => {
        this.leaveTimer = null;
        if (this.active) return;
        this.interactive = false;
        this.api.setInteractive(false);
      }, 80);
    }
  }

  /** Re-evaluate hover with the last known cursor position (call once per frame). */
  public recheck(): void {
    if (this.active || !this.cursor) return;
    const overCompanion = this.topmostNear(this.cursor.x, this.cursor.y) !== null;
    const overBubble = this.isOverBubble ? this.isOverBubble(this.cursor.x, this.cursor.y) : false;
    const over = overCompanion || overBubble;
    this.setInteractive(over);
    this.canvas.style.cursor = overBubble ? 'pointer' : overCompanion ? 'grab' : '';
  }

  public isHolding(): boolean {
    return this.active !== null;
  }

  private readonly onHover = (e: MouseEvent): void => {
    this.cursor = { x: e.clientX, y: e.clientY };
    if (this.active) {
      if (e.buttons === 0) {
        this.finish();
      }
      return;
    }
    this.recheck();
  };

  private readonly onMove = (e: PointerEvent): void => {
    this.cursor = { x: e.clientX, y: e.clientY };
    if (!this.active) return;
    // Safety check: if button released without pointerup (e.g. outside window bounds)
    if (e.buttons === 0) {
      this.finish(e);
      return;
    }
    this.active.pointerMove(e.clientX, e.clientY);
    this.canvas.style.cursor = this.active.isGrabbed() ? 'grabbing' : 'grab';
    e.preventDefault();
    this.onChange();
  };

  private readonly onDown = (e: PointerEvent): void => {
    if (this.active || e.button !== 0) return;
    if (this.isOverBubble && this.isOverBubble(e.clientX, e.clientY)) {
      if (this.onBubbleClick) this.onBubbleClick();
      e.preventDefault();
      return;
    }

    let hero = this.topmostAt(e.clientX, e.clientY);
    let downOk = hero ? hero.pointerDown(e.clientX, e.clientY) : false;

    // If exact point missed or rejected (e.g. clicked near edge where grab cursor was active),
    // probe nearby points to ensure grabbing feels responsive and seamless.
    if (!downOk) {
      const near = this.findNearCompanion(e.clientX, e.clientY);
      if (near) {
        hero = near.companion;
        downOk = hero.pointerDown(near.x, near.y);
      }
    }

    if (!hero || !downOk) return;

    this.active = hero;
    this.api.setGrabbed(true);
    this.onGrab(hero);
    e.preventDefault();
    this.setInteractive(true);
    this.canvas.style.cursor = 'grabbing';
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* optional */ }
    this.onChange();
  };

  private readonly onUp = (e: PointerEvent): void => {
    if (!this.active) return;
    e.preventDefault();
    this.finish(e);
  };

  private readonly onCancel = (e: PointerEvent): void => {
    if (!this.active) return;
    this.finish(e, true);
  };

  private readonly onMouseUp = (e: MouseEvent): void => {
    if (!this.active) return;
    this.finish(e);
  };

  private readonly onLostPointerCapture = (): void => {
    if (!this.active) return;
    this.finish();
  };

  private readonly onContext = (e: MouseEvent): void => {
    if (this.active || !this.topmostAt(e.clientX, e.clientY)) return;
    e.preventDefault();
    this.api.openMenu();
  };

  private readonly onBlur = (): void => {
    if (!this.active) return;
    this.finish(undefined, true);
  };

  private finish(e?: PointerEvent | MouseEvent, cancelled = false): void {
    if (this.active) {
      if (cancelled) {
        try { this.active.cancelInteraction(); } catch { /* ignore */ }
      } else {
        try { this.active.pointerUp(); } catch { /* ignore */ }
      }
      this.active = null;
    }
    if (e && 'pointerId' in e && typeof e.pointerId === 'number') {
      try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    }
    this.canvas.style.cursor = '';
    this.api.setGrabbed(false);
    this.onChange();
    this.recheck();
  }

  /** Drop any held companion and go click-through (used when pausing). */
  public release(): void {
    if (this.leaveTimer !== null) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    if (this.active) {
      this.finish(undefined, true);
    }
    if (this.interactive) {
      this.interactive = false;
      this.api.setInteractive(false);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release();
    window.removeEventListener('mousemove', this.onHover, true);
    window.removeEventListener('pointermove', this.onMove, true);
    window.removeEventListener('pointerdown', this.onDown, true);
    window.removeEventListener('pointerup', this.onUp, true);
    window.removeEventListener('pointercancel', this.onCancel, true);
    window.removeEventListener('mouseup', this.onMouseUp, true);
    this.canvas.removeEventListener('lostpointercapture', this.onLostPointerCapture);
    window.removeEventListener('contextmenu', this.onContext, true);
    window.removeEventListener('blur', this.onBlur);
  }
}
