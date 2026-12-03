import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { score, scoreColor, sortTasks } from "../lib/score";
import { childrenOf, listColor, placeColor, placeOptions } from "../lib/tree";
import { dropAttrs, registerPanner, startDrag } from "../state/dnd";
import { newList, newTask, saveList, saveTask, useData, useSettings } from "../state/store";
import { SPACES, STATUSES, type List, type Space, type Task } from "../types";
import type { ViewProps } from "./ListView";

interface MNode {
  key: string;
  label: string;
  kind: "root" | "space" | "list" | "task";
  task?: Task;
  color: string;
  children: MNode[];
  hidden: number; // collapsed descendants count
  x: number;
  y: number;
  h: number; // box height (grows when the label wraps)
  label2: Label;
}

const COL_W = 230;
const GAP = 10; // vertical space between boxes
const NODE_W = 196;
const NODE_H = 28; // height of a one-line box

/** Label sizing: full size, then slightly smaller, then wrap onto more lines at the smaller size. */
const FONT_FULL = 12.5;
const FONT_SMALL = 11;
const PAD_Y = 6;

interface Label {
  size: number;
  lines: string[];
  lineH: number;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
let fontFamily = "";
function textWidth(text: string, size: number, weight: number): number {
  if (measureCtx === undefined) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
    } catch {
      measureCtx = null;
    }
    fontFamily = getComputedStyle(document.body).fontFamily || "system-ui, sans-serif";
  }
  if (!measureCtx) return text.length * size * 0.56;
  measureCtx.font = `${weight} ${size}px ${fontFamily}`;
  return measureCtx.measureText(text).width;
}

function wrap(text: string, maxW: number, size: number, weight: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    if (textWidth(next, size, weight) <= maxW) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    // A single word wider than the box: break it by characters.
    cur = "";
    for (const ch of word) {
      if (cur && textWidth(cur + ch, size, weight) > maxW) {
        lines.push(cur);
        cur = ch;
      } else cur += ch;
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

const EMPTY_LABEL: Label = { size: FONT_FULL, lines: [""], lineH: 15 };

const labelCache = new Map<string, Label>();
function fitLabel(text: string, maxW: number, weight: number): Label {
  const key = `${weight}|${maxW}|${text}`;
  const hit = labelCache.get(key);
  if (hit) return hit;
  let out: Label;
  if (textWidth(text, FONT_FULL, weight) <= maxW) out = { size: FONT_FULL, lines: [text], lineH: 15 };
  else out = { size: FONT_SMALL, lines: wrap(text, maxW, FONT_SMALL, weight), lineH: 13.5 };
  if (labelCache.size > 2000) labelCache.clear();
  labelCache.set(key, out);
  return out;
}

/** Where the add panel will put things: "space:listId" like placeOptions, or a task to add sub-tasks under. */
type AddTarget = { place: string } | { taskId: string };

function AddPanel({
  target,
  setTarget,
  onAdded,
  onClose,
}: {
  target: AddTarget;
  setTarget: (t: AddTarget) => void;
  onAdded: (foldKey: string) => void;
  onClose: () => void;
}) {
  const { lists, tasks } = useData();
  const [text, setText] = useState("");
  const [added, setAdded] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const parent = "taskId" in target ? tasks.find((t) => t.id === target.taskId) : null;

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => input.current?.focus(), [JSON.stringify(target)]);

  const add = (kind: "task" | "list") => {
    const title = text.trim();
    if (!title) return input.current?.focus();
    if (parent) {
      void saveTask(newTask({ title, space: parent.space, listId: parent.listId, parentId: parent.id }));
    } else if ("place" in target) {
      const [space, listId] = target.place.split(":") as [Space, string];
      if (kind === "task") void saveTask(newTask({ title, space, listId: listId || null }));
      else void saveList(newList({ name: title, space, parentId: listId || null }));
      onAdded(listId || space);
    }
    setText("");
    setAdded(`Added “${title}”`);
    input.current?.focus();
  };

  return (
    <form
      className="map-add-panel"
      onSubmit={(e) => {
        e.preventDefault();
        add("task");
      }}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="map-add-row">
        <label className="map-add-where">
          Add to
          <select
            value={parent ? "task" : "place" in target ? target.place : ""}
            onChange={(e) => e.target.value !== "task" && setTarget({ place: e.target.value })}
          >
            {parent && <option value="task">Sub-task of “{trunc(parent.title, 30)}”</option>}
            {placeOptions(lists).map((pl) => (
              <option key={pl.value} value={pl.value}>
                {pl.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="x" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder="Name" aria-label="Name" />
      <div className="map-add-row">
        <span className="muted small grow">{added}</span>
        {!parent && (
          <button type="button" className="btn" onClick={() => add("list")}>
            Add list
          </button>
        )}
        <button type="submit" className="btn primary">
          {parent ? "Add sub-task" : "Add task"}
        </button>
      </div>
    </form>
  );
}

export function MindMapView({ scope, tasks, onOpen }: ViewProps) {
  const { lists } = useData();
  const { defaultSpace } = useSettings();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState<AddTarget | null>(null);
  const [view, setView] = useState({ x: 40, y: 40, k: 1 });
  const svgRef = useRef<SVGSVGElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const lastPinch = useRef<number | null>(null);
  const moved = useRef(false);

  const tree = useMemo(() => {
    const visible = new Set(tasks.map((t) => t.id));
    const taskNode = (t: Task): MNode => ({
      key: t.id,
      label: t.title,
      kind: "task",
      task: t,
      color: placeColor(lists, t.listId, t.space),
      children: sortTasks(
        tasks.filter((k) => k.parentId === t.id),
        "manual",
      ).map(taskNode),
      hidden: 0,
      x: 0,
      y: 0,
      h: NODE_H,
      label2: EMPTY_LABEL,
    });
    const taskNodes = (space: Space, listId: string | null): MNode[] =>
      sortTasks(
        tasks.filter((t) => t.space === space && t.listId === listId && !(t.parentId && visible.has(t.parentId))),
        "manual",
      ).map(taskNode);

    const listNode = (l: List): MNode | null => {
      if (l.closed && !(scope.kind === "list" && scope.id === l.id)) return null;
      const kids = [
        ...taskNodes(l.space, l.id),
        ...childrenOf(lists, l.id, l.space)
          .map(listNode)
          .filter((x): x is MNode => !!x),
      ];
      return collapse({ key: l.id, label: l.name, kind: "list", color: listColor(lists, l.id), children: kids, hidden: 0, x: 0, y: 0, h: NODE_H, label2: EMPTY_LABEL });
    };
    const spaceNode = (space: Space): MNode => {
      const sp = SPACES.find((s) => s.id === space)!;
      const kids = [
        ...taskNodes(space, null),
        ...childrenOf(lists, null, space)
          .map(listNode)
          .filter((x): x is MNode => !!x),
      ];
      return collapse({ key: space, label: `${sp.emoji} ${sp.name}`, kind: "space", color: sp.color, children: kids, hidden: 0, x: 0, y: 0, h: NODE_H, label2: EMPTY_LABEL });
    };
    const countAll = (n: MNode): number => n.children.reduce((s, c) => s + 1 + countAll(c), 0) + n.hidden;
    function collapse(n: MNode): MNode {
      if (collapsed[n.key] && n.children.length) {
        n.hidden = countAll(n);
        n.children = [];
      }
      return n;
    }

    let root: MNode;
    if (scope.kind === "all")
      root = { key: "root", label: "✨ Everything", kind: "root", color: "var(--accent)", children: SPACES.map((s) => spaceNode(s.id)), hidden: 0, x: 0, y: 0, h: NODE_H, label2: EMPTY_LABEL };
    else if (scope.kind === "space") root = spaceNode(scope.space);
    else {
      const l = lists.find((x) => x.id === scope.id);
      root = (l && listNode(l)) ?? { key: "none", label: "Empty", kind: "root", color: "var(--accent)", children: [], hidden: 0, x: 0, y: 0, h: NODE_H, label2: EMPTY_LABEL };
    }

    // Size each box to its label: shrink the text a little first, then wrap and grow taller.
    const size = (n: MNode) => {
      const weight = n.kind === "task" ? 400 : n.kind === "list" ? 600 : 700;
      const left = n.task ? 24 : 12;
      const right = n.task ? 36 : 12; // room for the score
      const text = n.label + (n.hidden ? ` (+${n.hidden})` : "");
      n.label2 = fitLabel(text, NODE_W - left - right, weight);
      n.h = Math.max(NODE_H, Math.ceil(n.label2.lines.length * n.label2.lineH + PAD_Y * 2));
      n.children.forEach(size);
    };
    size(root);

    // Tidy horizontal layout: leaves stacked, parents centred on children.
    let cursor = 0;
    const shift = (n: MNode, dy: number) => {
      n.y += dy;
      n.children.forEach((c) => shift(c, dy));
    };
    const place = (n: MNode, depth: number) => {
      n.x = depth * COL_W;
      if (!n.children.length) {
        n.y = cursor;
        cursor += n.h + GAP;
        return;
      }
      const start = cursor;
      n.children.forEach((c) => place(c, depth + 1));
      const first = n.children[0];
      const last = n.children[n.children.length - 1];
      n.y = (first.y + last.y + last.h) / 2 - n.h / 2;
      // A tall parent over few children: push the whole branch down so it doesn't overlap the one above.
      if (n.y < start) shift(n, start - n.y);
      cursor = Math.max(cursor, n.y + n.h + GAP);
    };
    place(root, 0);
    return root;
  }, [lists, tasks, scope, collapsed]);

  const nodes: MNode[] = [];
  const edges: [MNode, MNode][] = [];
  const walk = (n: MNode) => {
    nodes.push(n);
    n.children.forEach((c) => {
      edges.push([n, c]);
      walk(c);
    });
  };
  walk(tree);

  const fit = () => {
    const el = svgRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const maxX = Math.max(...nodes.map((n) => n.x)) + NODE_W;
    const maxY = Math.max(...nodes.map((n) => n.y + n.h));
    const k = Math.min(1.2, Math.max(0.25, Math.min((w - 40) / maxX, (h - 40) / maxY)));
    setView({ k, x: 20, y: Math.max(20, (h - maxY * k) / 2) });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(fit, [scope]);

  const zoomAt = (factor: number, cx: number, cy: number) =>
    setView((v) => {
      const k = Math.min(3, Math.max(0.2, v.k * factor));
      const f = k / v.k;
      return { k, x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f };
    });

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    registerPanner(el, (dx, dy) => setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy })));
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved.current = false;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y) > 2) moved.current = true;
    if (pointers.current.size === 1) {
      if (moved.current) (e.target as Element).setPointerCapture?.(e.pointerId);
      setView((v) => ({ ...v, x: v.x + cur.x - prev.x, y: v.y + cur.y - prev.y }));
    } else if (pointers.current.size === 2) {
      pointers.current.set(e.pointerId, cur);
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (lastPinch.current) {
        const r = svgRef.current!.getBoundingClientRect();
        zoomAt(d / lastPinch.current, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      }
      lastPinch.current = d;
      return;
    }
    pointers.current.set(e.pointerId, cur);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) lastPinch.current = null;
  };

  const click = (n: MNode) => {
    if (moved.current) return;
    if (n.kind === "task") onOpen(n.key);
    else if (n.kind !== "root") setCollapsed((c) => ({ ...c, [n.key]: !c[n.key] }));
  };

  return (
    <div className="view mindmap">
      <div className="map-controls">
        <button className="icon-btn" onClick={() => zoomAt(1.2, 200, 200)}>
          ＋
        </button>
        <button className="icon-btn" onClick={() => zoomAt(1 / 1.2, 200, 200)}>
          －
        </button>
        <button className="icon-btn" onClick={fit}>
          ⤢
        </button>
        <button
          className="btn map-add-btn"
          aria-expanded={!!adding}
          onClick={() =>
            setAdding(
              adding
                ? null
                : { place: scope.kind === "list" ? `${lists.find((l) => l.id === scope.id)?.space ?? defaultSpace}:${scope.id}` : `${scope.kind === "space" ? scope.space : defaultSpace}:` },
            )
          }
        >
          ＋ Add
        </button>
        <span className="muted small">Tap a list to fold it · tap a task to open · ＋ adds under it · drag to move (on a phone, press and hold first)</span>
      </div>
      {adding && (
        <AddPanel
          target={adding}
          setTarget={setAdding}
          onClose={() => setAdding(null)}
          onAdded={(key) => setCollapsed((c) => ({ ...c, [key]: false }))}
        />
      )}
      <svg
        ref={svgRef}
        className="map-svg"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {edges.map(([a, b]) => {
            const x1 = a.x + NODE_W;
            const y1 = a.y + a.h / 2;
            const x2 = b.x;
            const y2 = b.y + b.h / 2;
            const mx = (x1 + x2) / 2;
            return <path key={a.key + b.key} className="map-edge" style={{ stroke: b.color }} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} />;
          })}
          {nodes.map((n) => {
            const t = n.task;
            const st = t ? STATUSES.find((s) => s.id === t.status)! : null;
            const s = t ? score(t) : null;
            return (
              <g
                key={n.key}
                transform={`translate(${n.x},${n.y})`}
                className={`map-node ${n.kind} ${t?.status === "done" ? "done" : ""}`}
                style={{ "--c": n.color } as CSSProperties}
                onClick={() => click(n)}
                {...(n.kind !== "root" ? dropAttrs(n.kind, n.key) : {})}
                onPointerDown={(e) => {
                  if (n.kind !== "task" && n.kind !== "list") return;
                  // A mouse on a node drags it. A finger may still be panning or pinching until a long press.
                  if (e.pointerType === "mouse") {
                    e.stopPropagation();
                    moved.current = false;
                  }
                  startDrag(e, { kind: n.kind, id: n.key, label: n.label, color: n.color }, {
                    onActivate: () => {
                      pointers.current.clear();
                      lastPinch.current = null;
                    },
                  });
                }}
              >
                <line className="drop-line before" x1={0} x2={NODE_W} y1={-4} y2={-4} />
                <line className="drop-line after" x1={0} x2={NODE_W} y1={n.h + 4} y2={n.h + 4} />
                <rect width={NODE_W} height={n.h} rx={n.kind === "task" ? 6 : 14} />
                {st && <circle cx={12} cy={n.h / 2} r={5} fill={st.color} />}
                <text className="map-label" style={{ fontSize: n.label2.size }}>
                  {n.label2.lines.map((line, i) => (
                    <tspan
                      key={i}
                      x={t ? 24 : 12}
                      y={(n.h - n.label2.lines.length * n.label2.lineH) / 2 + n.label2.lineH * (i + 0.5) + n.label2.size * 0.36}
                    >
                      {line}
                    </tspan>
                  ))}
                </text>
                {t && s !== null && (
                  <text x={NODE_W - 14} y={n.h / 2 + 4.5} textAnchor="end" className="map-score" fill={scoreColor(s)}>
                    {s}
                  </text>
                )}
                {n.kind !== "root" && (
                  <g
                    className="map-add"
                    role="button"
                    aria-label={`Add under ${n.label}`}
                    transform={`translate(${NODE_W},${n.h / 2})`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      const home = n.kind === "list" ? `${lists.find((l) => l.id === n.key)?.space}:${n.key}` : `${n.key}:`;
                      setAdding(n.kind === "task" ? { taskId: n.key } : { place: home });
                    }}
                  >
                    <circle className="map-add-hit" r={16} />
                    <circle className="map-add-dot" r={9} />
                    <text textAnchor="middle" y={4.5}>
                      +
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
