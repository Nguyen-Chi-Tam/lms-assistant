'use client';

import { useEffect, useRef } from 'react';

type TrailPoint = {
  x: number;
  y: number;
  time: number;
};

const TRAIL_LIFETIME_MS = 280;
const MAX_TRAIL_POINTS = 18;

/**
 * Lightweight fixed-overlay pointer glow & short luminous trace
 * for mouse movement and touch interaction. Auto-idles when inactive.
 */
export function PointerGlow() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const trail: TrailPoint[] = [];
    let pointerX = -999;
    let pointerY = -999;
    let pointerActive = false;
    let glowOpacity = 0;
    let rafId: number | null = null;

    const scheduleFrame = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    const pushPoint = (x: number, y: number, active: boolean) => {
      pointerX = x;
      pointerY = y;
      pointerActive = active;
      const now = performance.now();
      const last = trail[trail.length - 1];
      if (!last || Math.hypot(x - last.x, y - last.y) >= 2.5) {
        trail.push({ x, y, time: now });
        if (trail.length > MAX_TRAIL_POINTS) {
          trail.shift();
        }
      }
      scheduleFrame();
    };

    const onPointerMove = (e: PointerEvent) => {
      // On touch devices, only glow while finger is actually touching (buttons > 0 or touch pointerType)
      if (e.pointerType === 'touch' && e.pressure === 0 && e.buttons === 0) return;
      pushPoint(e.clientX, e.clientY, true);
    };

    const onPointerDown = (e: PointerEvent) => {
      pushPoint(e.clientX, e.clientY, true);
    };

    const onPointerRelease = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        pointerActive = false;
        scheduleFrame();
      }
    };

    const onMouseLeaveWindow = () => {
      pointerActive = false;
      scheduleFrame();
    };

    const render = (now: number) => {
      rafId = null;
      ctx.clearRect(0, 0, width, height);

      // Prune expired trail points
      while (trail.length > 0 && now - trail[0].time > TRAIL_LIFETIME_MS) {
        trail.shift();
      }

      // Smoothly ramp ambient glow opacity in/out
      const targetOpacity = pointerActive ? 1 : 0;
      glowOpacity += (targetOpacity - glowOpacity) * (pointerActive ? 0.22 : 0.14);
      if (Math.abs(targetOpacity - glowOpacity) < 0.01) {
        glowOpacity = targetOpacity;
      }

      // 1. Soft ambient light glow around pointer
      if (glowOpacity > 0.01 && pointerX > -500 && pointerY > -500) {
        const radius = 120;
        const grad = ctx.createRadialGradient(pointerX, pointerY, 0, pointerX, pointerY, radius);
        grad.addColorStop(0, `rgba(247, 203, 212, ${0.14 * glowOpacity})`);
        grad.addColorStop(0.35, `rgba(185, 43, 71, ${0.075 * glowOpacity})`);
        grad.addColorStop(1, 'rgba(185, 43, 71, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(pointerX, pointerY, radius, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2. Small luminous trace behind movement
      if (trail.length >= 2) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < trail.length; i++) {
          const prev = trail[i - 1];
          const curr = trail[i];
          const ageRatio = 1 - (now - curr.time) / TRAIL_LIFETIME_MS;
          if (ageRatio <= 0) continue;
          const progress = i / (trail.length - 1);
          const strength = ageRatio * progress;

          ctx.strokeStyle = `rgba(240, 163, 178, ${0.38 * strength})`;
          ctx.lineWidth = Math.max(1, 5.5 * strength);
          ctx.beginPath();
          ctx.moveTo(prev.x, prev.y);
          ctx.lineTo(curr.x, curr.y);
          ctx.stroke();
        }
      }

      // Keep animating only while fading or while trail still has live points
      if (trail.length > 0 || (glowOpacity > 0.01 && !pointerActive) || (pointerActive && glowOpacity < 0.99)) {
        scheduleFrame();
      }
    };

    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerRelease, { passive: true });
    window.addEventListener('pointercancel', onPointerRelease, { passive: true });
    document.addEventListener('mouseleave', onMouseLeaveWindow, { passive: true });
    window.addEventListener('blur', onMouseLeaveWindow, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
      document.removeEventListener('mouseleave', onMouseLeaveWindow);
      window.removeEventListener('blur', onMouseLeaveWindow);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 9999,
      }}
    />
  );
}
