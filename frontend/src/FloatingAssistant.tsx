import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Button, Space } from 'antd';
import { CloseOutlined, CompressOutlined, ExpandOutlined, HolderOutlined, RobotOutlined } from '@ant-design/icons';
import { BrandMark } from './themeMode';

type Point = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };
type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'se' | 'sw';

const FAB_KEY = 'opspilot.assistant-fab-pos';
const WIN_KEY = 'opspilot.assistant-win-rect';
const FAB_SIZE = 48;
const MARGIN = 12;

function viewport() {
  return { vw: window.innerWidth, vh: window.innerHeight };
}

function clampFab(pos: Point): Point {
  const { vw, vh } = viewport();
  return {
    x: Math.max(MARGIN, Math.min(vw - FAB_SIZE - MARGIN, Math.round(pos.x))),
    y: Math.max(MARGIN, Math.min(vh - FAB_SIZE - MARGIN, Math.round(pos.y))),
  };
}

function defaultFab(): Point {
  const { vw, vh } = viewport();
  return clampFab({ x: vw - FAB_SIZE - 24, y: vh - FAB_SIZE - 26 });
}

function hasSavedFab(): boolean {
  try {
    const raw = JSON.parse(localStorage.getItem(FAB_KEY) || 'null');
    return Boolean(raw && typeof raw.x === 'number' && typeof raw.y === 'number');
  } catch {
    return false;
  }
}

function loadFab(): Point {
  try {
    const raw = JSON.parse(localStorage.getItem(FAB_KEY) || 'null');
    if (raw && typeof raw.x === 'number' && typeof raw.y === 'number') return clampFab(raw);
  } catch { /* 使用默认右下角位置 */ }
  return defaultFab();
}

function clampWin(rect: Rect): Rect {
  const { vw, vh } = viewport();
  const maxW = Math.max(320, vw - MARGIN * 2);
  const maxH = Math.max(360, vh - MARGIN * 2);
  const minW = Math.min(400, maxW);
  const minH = Math.min(440, maxH);
  const w = Math.max(minW, Math.min(maxW, Math.round(rect.w)));
  const h = Math.max(minH, Math.min(maxH, Math.round(rect.h)));
  const x = Math.max(MARGIN, Math.min(vw - w - MARGIN, Math.round(rect.x)));
  const y = Math.max(MARGIN, Math.min(vh - h - MARGIN, Math.round(rect.y)));
  return { x, y, w, h };
}

function defaultWin(): Rect {
  const { vw, vh } = viewport();
  const w = Math.min(780, vw - 40);
  const h = Math.min(680, vh - 80);
  return clampWin({
    w,
    h,
    x: vw - w - 24,
    y: Math.max(54, Math.round((vh - h) / 2)),
  });
}

function loadWin(): Rect {
  try {
    const raw = JSON.parse(localStorage.getItem(WIN_KEY) || 'null');
    if (
      raw &&
      typeof raw.x === 'number' &&
      typeof raw.y === 'number' &&
      typeof raw.w === 'number' &&
      typeof raw.h === 'number'
    ) {
      return clampWin(raw);
    }
  } catch { /* 使用默认尺寸与位置 */ }
  return defaultWin();
}

export default function FloatingAssistant({
  open,
  mounted,
  online,
  mobile,
  hideLauncher,
  onToggle,
  onClose,
  children,
}: {
  open: boolean;
  mounted: boolean;
  online: boolean;
  mobile: boolean;
  hideLauncher: boolean;
  onToggle: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const [fabPos, setFabPos] = useState<Point>(loadFab);
  const [winRect, setWinRect] = useState<Rect>(loadWin);
  const [maximized, setMaximized] = useState(false);
  const [draggingFab, setDraggingFab] = useState(false);
  const [interactingWin, setInteractingWin] = useState(false);

  const fabDrag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const winDrag = useRef<{
    mode: 'move' | ResizeEdge;
    pointerId: number;
    startX: number;
    startY: number;
    origin: Rect;
  } | null>(null);

  const userPositionedFab = useRef(hasSavedFab());

  useEffect(() => {
    const onResize = () => {
      setFabPos(prev => (userPositionedFab.current ? clampFab(prev) : defaultFab()));
      setWinRect(prev => clampWin(prev));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  function onFabPointerDown(e: ReactPointerEvent<HTMLButtonElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    fabDrag.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: fabPos.x,
      originY: fabPos.y,
      moved: false,
    };
  }

  function onFabPointerMove(e: ReactPointerEvent<HTMLButtonElement>) {
    const state = fabDrag.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    if (!state.moved && Math.hypot(dx, dy) > 5) {
      state.moved = true;
      setDraggingFab(true);
    }
    if (state.moved) {
      setFabPos(clampFab({ x: state.originX + dx, y: state.originY + dy }));
    }
  }

  function onFabPointerUp(e: ReactPointerEvent<HTMLButtonElement>) {
    const state = fabDrag.current;
    if (!state || state.pointerId !== e.pointerId) return;
    fabDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDraggingFab(false);
    if (state.moved) {
      userPositionedFab.current = true;
      const finalPos = clampFab({
        x: state.originX + (e.clientX - state.startX),
        y: state.originY + (e.clientY - state.startY),
      });
      setFabPos(finalPos);
      try {
        localStorage.setItem(FAB_KEY, JSON.stringify(finalPos));
      } catch { /* 忽略隐私模式存储限制 */ }
    } else {
      onToggle();
    }
  }

  function onFabPointerCancel(e: ReactPointerEvent<HTMLButtonElement>) {
    if (fabDrag.current?.pointerId === e.pointerId) {
      fabDrag.current = null;
      setDraggingFab(false);
    }
  }

  function startWindowMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || maximized || mobile) return;
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    winDrag.current = {
      mode: 'move',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origin: winRect,
    };
    setInteractingWin(true);
  }

  function startWindowResize(edge: ResizeEdge, e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || maximized || mobile) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    winDrag.current = {
      mode: edge,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origin: winRect,
    };
    setInteractingWin(true);
  }

  function onWindowPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const state = winDrag.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    const { vw, vh } = viewport();
    const minW = Math.min(400, vw - MARGIN * 2);
    const minH = Math.min(440, vh - MARGIN * 2);
    const o = state.origin;

    if (state.mode === 'move') {
      setWinRect(clampWin({ x: o.x + dx, y: o.y + dy, w: o.w, h: o.h }));
      return;
    }

    let { x, y, w, h } = o;
    if (state.mode === 'e' || state.mode === 'se') {
      w = Math.max(minW, Math.min(vw - o.x - MARGIN, o.w + dx));
    }
    if (state.mode === 's' || state.mode === 'se' || state.mode === 'sw') {
      h = Math.max(minH, Math.min(vh - o.y - MARGIN, o.h + dy));
    }
    if (state.mode === 'w' || state.mode === 'sw') {
      const maxRight = o.x + o.w;
      const nextX = Math.max(MARGIN, Math.min(maxRight - minW, o.x + dx));
      x = nextX;
      w = maxRight - nextX;
    }
    if (state.mode === 'n') {
      const maxBottom = o.y + o.h;
      const nextY = Math.max(MARGIN, Math.min(maxBottom - minH, o.y + dy));
      y = nextY;
      h = maxBottom - nextY;
    }
    setWinRect({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  }

  function finishWindowInteract(e: ReactPointerEvent<HTMLDivElement>) {
    const state = winDrag.current;
    if (!state || state.pointerId !== e.pointerId) return;
    winDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setInteractingWin(false);
    setWinRect(current => {
      const next = clampWin(current);
      try {
        localStorage.setItem(WIN_KEY, JSON.stringify(next));
      } catch { /* 忽略隐私模式存储限制 */ }
      return next;
    });
  }

  const windowStyle =
    mobile || maximized
      ? undefined
      : {
          left: `${winRect.x}px`,
          top: `${winRect.y}px`,
          width: `${winRect.w}px`,
          height: `${winRect.h}px`,
        };

  return (
    <>
      {!hideLauncher && <button
        type="button"
        className={`shell-fab ${open ? 'is-open' : ''} ${draggingFab ? 'is-dragging' : ''}`}
        style={{ left: `${fabPos.x}px`, top: `${fabPos.y}px` }}
        aria-label="智能维护助手"
        aria-expanded={open}
        title="AI 助手（点击打开/收起，按住可拖动位置）"
        onPointerDown={onFabPointerDown}
        onPointerMove={onFabPointerMove}
        onPointerUp={onFabPointerUp}
        onPointerCancel={onFabPointerCancel}
      >
        <RobotOutlined aria-hidden="true" />
        <i className={online ? 'online' : ''} aria-hidden="true" />
      </button>}

      {(mounted || open) && (
        <aside
          className={`assistant-surface shell-assistant-win ${maximized ? 'is-maximized' : ''} ${mobile ? 'is-mobile' : ''} ${interactingWin ? 'is-dragging' : ''}`}
          style={windowStyle}
          aria-label="OpsWarden 运维助手"
          hidden={!open}
        >
          <div
            className="shell-assistant-head"
            onPointerDown={startWindowMove}
            onPointerMove={onWindowPointerMove}
            onPointerUp={finishWindowInteract}
            onPointerCancel={finishWindowInteract}
            onDoubleClick={e => {
              if (mobile) return;
              if ((e.target as HTMLElement).closest('button')) return;
              setMaximized(v => !v);
            }}
          >
            <span className="shell-assistant-brand">
              {!mobile && !maximized && <HolderOutlined className="shell-win-grip" aria-hidden="true" />}
              <BrandMark size={20} />
              <strong>OpsWarden 助手</strong>
              {!mobile && !maximized && <small className="shell-win-hint">拖拽移动 · 边角缩放</small>}
            </span>
            <Space size={4}>
              {!mobile && (
                <Button
                  type="text"
                  size="small"
                  icon={maximized ? <CompressOutlined /> : <ExpandOutlined />}
                  aria-label={maximized ? '还原窗口大小' : '最大化窗口'}
                  title={maximized ? '还原窗口大小' : '最大化窗口'}
                  onClick={() => setMaximized(v => !v)}
                />
              )}
              <Button
                type="text"
                size="small"
                icon={<CloseOutlined />}
                aria-label="关闭运维助手"
                title="关闭运维助手 (Esc)"
                onClick={onClose}
              />
            </Space>
          </div>

          <div className="shell-assistant-body">{children}</div>

          {!mobile && !maximized && (
            <>
              <div
                className="shell-win-resize shell-win-resize-n"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('n', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
              <div
                className="shell-win-resize shell-win-resize-e"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('e', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
              <div
                className="shell-win-resize shell-win-resize-s"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('s', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
              <div
                className="shell-win-resize shell-win-resize-w"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('w', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
              <div
                className="shell-win-resize shell-win-resize-sw"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('sw', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
              <div
                className="shell-win-resize shell-win-resize-se"
                title="拖拽调整窗口大小"
                aria-hidden="true"
                onPointerDown={e => startWindowResize('se', e)}
                onPointerMove={onWindowPointerMove}
                onPointerUp={finishWindowInteract}
                onPointerCancel={finishWindowInteract}
              />
            </>
          )}
        </aside>
      )}
    </>
  );
}
