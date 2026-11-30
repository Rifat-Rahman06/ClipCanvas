import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Editor } from '@tiptap/react';
import {
  Background,
  BackgroundVariant,
  NodeToolbar,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  NodeResizer,
  NodeResizeControl,
  ResizeControlVariant,
  SelectionMode,
  getNodesBounds,
  getViewportForBounds,
  useNodesState,
  useReactFlow,
  useStore,
  useViewport,
  ViewportPortal,
  type Node,
  type NodeProps,
  type OnMove,
  type OnMoveEnd,
  type OnMoveStart,
  type OnNodeDrag,
  type OnResize,
  type OnResizeEnd,
  type OnResizeStart,
  type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Download,
  FileCode,
  FileText,
  Plus,
  Scan,
  Search,
  Trash2,
  StickyNote,
  X,
} from 'lucide-react';
import {
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  SINGLE_CLICK_ZOOM_MAX,
  SINGLE_CLICK_ZOOM_MIN,
  TOUCHPAD_ZOOM_SENSITIVITY_DEFAULT,
  TOUCHPAD_ZOOM_SENSITIVITY_MAX,
  TOUCHPAD_ZOOM_SENSITIVITY_MIN,
  type AppSettings,
  type Canvas,
  type Note,
  type NoteContentSnapshot,
  type NoteInsertion,
  type NoteLayout,
  type NotePatch,
  type UpdateNoteOptions,
} from '../types';
import { defaultNoteLayout } from '../services/db/repository';
import { useSelectionAutoScroll } from '../hooks/useSelectionAutoScroll';
import { classNames } from '../lib/utils';
import { buildSelectionDownloads, type NoteDownloadFormat } from '../lib/noteDownload';
import {
  batchExportErrorMessage,
  isBatchExportAbort,
  requestBatchExport,
} from '../services/import-export/batchDownload';
import { useToast } from '../state/ToastContext';
import {
  SNAP_ACTIVATE_DISTANCE_PX,
  SNAP_RELEASE_DISTANCE_PX,
  findAlignmentSnap,
  type AlignmentGuide,
  type AxisLock,
} from '../lib/snapping';
import { Button, IconButton } from './Button';
import { ActionMenu } from './ActionMenu';
import { ActiveNoteToolbar } from './ActiveNoteToolbar';
import { CanvasNoteTitlePanel } from './CanvasNoteTitlePanel';
import {
  NoteCard,
  type BeginEditOptions,
  type EditAnchor,
  type NoteCardAction,
} from './NoteCard';

// How much space to leave around the caret before the viewport follows it.
const CARET_VIEWPORT_MARGIN = 20;
// Targets that must never start an empty-canvas note creation.
const CANVAS_DOUBLE_CLICK_IGNORE =
  '.react-flow__node, .note-card, .note-anchored-toolbar, .react-flow__panel, ' +
  '.canvas-empty, .canvas-note-title-panel, button, a, input, textarea, select, ' +
  '[contenteditable="true"]';

// Single-click focus used to use one fixed zoom everywhere. In a full-size tab
// that leaves most of the canvas empty, while a narrow side panel can clip a
// wide element. Aim for a readable target width derived from both viewport
// dimensions, then let the user scale that automatic result.
const FOCUS_TARGET_WIDTH_RATIO = 0.78;
const FOCUS_TARGET_WIDTH_HEIGHT_RATIO = 1.2;
const FOCUS_TARGET_WIDTH_MIN = 280;
const FOCUS_TARGET_WIDTH_MAX = 980;
const FOCUS_ZOOM_MIN = 0.3;
const FOCUS_ZOOM_MAX = CANVAS_MAX_ZOOM;
// How close (in screen pixels) a focused note may drift from its single-click
// horizontal center before manual panning snaps it back. The zones beside the
// centered position act as the invisible sticky guides.
const HORIZONTAL_SNAP_DISTANCE = 32;
// Below this zoom level a note's 16px body text is too small to read, so the
// fixed title panel takes over on hover.
const TITLE_PANEL_MAX_ZOOM = 0.45;
// Dismissal is deliberately quick; a longer grace period made the panel feel
// stuck after the pointer left the note.
const TITLE_PANEL_HIDE_DELAY_MS = 150;
// While the pointer travels upward toward the panel, allow a longer
// self-resetting grace period so crossing the canvas never hides it mid-trip.
const TITLE_PANEL_TRAVEL_TIMEOUT_MS = 500;
// The panel sits inside the top 56px of the canvas; entering this strip keeps
// it alive without any timer.
const TITLE_PANEL_HOVER_ZONE = 56;

// The selected-element toolbar matches the canvas fit button: 26px raised
// squares separated by 6px, with 15px icons. Keep its measured footprint here
// so the right side is chosen whenever it actually fits. When neither side has
// room (a note zoomed to near canvas width), the full toolbar is hidden and the
// canvas fit panel shows only the Insert selected text action.
const TOOLBAR_GAP = 8;
const TOOLBAR_BUTTON_SIZE = 26;
// The unified card adds a small padding and border around the icon column.
const TOOLBAR_PADDING = 3;
const TOOLBAR_BORDER = 1;
const TOOLBAR_WIDTH =
  TOOLBAR_BUTTON_SIZE + (TOOLBAR_PADDING + TOOLBAR_BORDER) * 2;
const TOOLBAR_HALF_HEIGHT = 92;

// The edge-triggered toolbar floats inside the active note, set off from the
// outline by a visible gap. The gap also gives the pointer a short strip to
// travel across between the edge and the toolbar.
const EDGE_TOOLBAR_GAP = 8;
// Edge-triggered toolbar. The pointer triggers it when crossing outside
// the active note's left or right edge. A small outside band keeps the
// toolbar alive while the pointer moves from the edge to the toolbar.
const EDGE_TOOLBAR_OUTSIDE_PX = 4;
// Dismissal is deliberately unhurried: the pointer often crosses the note
// edge on its way to the toolbar, so it gets a few hundred milliseconds to
// reach it before the toolbar hides. Returning before the timer expires
// cancels the dismissal.
const EDGE_TOOLBAR_HIDE_DELAY_MS = 450;
// The exit is a quick fade so the toolbar bows out instead of blinking away.
const EDGE_TOOLBAR_EXIT_MS = 90;

type EdgeToolbarSide = 'left' | 'right';

const SEARCH_HIGHLIGHT_ALL = 'clipcanvas-canvas-search-all';
const SEARCH_HIGHLIGHT_CURRENT = 'clipcanvas-canvas-search-current';

interface CanvasSearchMatch {
  noteId: string;
  range: Range;
}

interface HighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

type HighlightConstructorLike = new (...ranges: Range[]) => unknown;

function getSearchHighlightSupport(): {
  registry: HighlightRegistryLike;
  Highlight: HighlightConstructorLike;
} | null {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: HighlightConstructorLike })
    .Highlight;
  return registry && HighlightCtor ? { registry, Highlight: HighlightCtor } : null;
}

function clearCanvasSearchHighlights() {
  const support = getSearchHighlightSupport();
  if (!support) return;
  support.registry.delete(SEARCH_HIGHLIGHT_ALL);
  support.registry.delete(SEARCH_HIGHLIGHT_CURRENT);
}

function applyCanvasSearchHighlights(matches: CanvasSearchMatch[], activeIndex: number) {
  const support = getSearchHighlightSupport();
  if (!support) return;
  const currentIndex =
    matches.length > 0
      ? Math.min(Math.max(activeIndex, 0), matches.length - 1)
      : -1;
  const otherRanges = matches
    .filter((_match, index) => index !== currentIndex)
    .map((match) => match.range);

  if (otherRanges.length > 0) {
    support.registry.set(
      SEARCH_HIGHLIGHT_ALL,
      new support.Highlight(...otherRanges),
    );
  } else {
    support.registry.delete(SEARCH_HIGHLIGHT_ALL);
  }

  if (currentIndex >= 0) {
    support.registry.set(
      SEARCH_HIGHLIGHT_CURRENT,
      new support.Highlight(matches[currentIndex].range),
    );
  } else {
    support.registry.delete(SEARCH_HIGHLIGHT_CURRENT);
  }
}

function escapeSearchPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectCanvasSearchMatches(
  container: HTMLElement,
  rawQuery: string,
): CanvasSearchMatch[] {
  const query = rawQuery.trim();
  if (!query) return [];

  const pattern = new RegExp(escapeSearchPattern(query), 'giu');
  const cards = container.querySelectorAll<HTMLElement>(
    '.react-flow__node[data-id] .note-card',
  );
  const matches: CanvasSearchMatch[] = [];

  for (const card of cards) {
    const noteId = card.closest('.react-flow__node')?.getAttribute('data-id');
    if (!noteId) continue;

    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const text = node.nodeValue;
        if (!text || !text.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (
          !parent ||
          parent.closest('[hidden], .note-preview-empty, .note-badge')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let textNode = walker.nextNode();
    while (textNode) {
      const text = textNode.nodeValue ?? '';
      pattern.lastIndex = 0;
      let hit = pattern.exec(text);
      while (hit) {
        if (hit[0].length === 0) {
          pattern.lastIndex += 1;
          hit = pattern.exec(text);
          continue;
        }
        const range = document.createRange();
        range.setStart(textNode, hit.index);
        range.setEnd(textNode, hit.index + hit[0].length);
        matches.push({ noteId, range });
        hit = pattern.exec(text);
      }
      textNode = walker.nextNode();
    }
  }

  return matches;
}

function focusZoomForElement(
  elementWidth: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  const targetWidth = Math.min(
    FOCUS_TARGET_WIDTH_MAX,
    Math.max(
      FOCUS_TARGET_WIDTH_MIN,
      Math.min(
        viewportWidth * FOCUS_TARGET_WIDTH_RATIO,
        viewportHeight * FOCUS_TARGET_WIDTH_HEIGHT_RATIO,
      ),
    ),
  );
  return Math.min(
    FOCUS_ZOOM_MAX,
    Math.max(FOCUS_ZOOM_MIN, targetWidth / Math.max(1, elementWidth)),
  );
}

/**
 * Measures the collapsed caret of the focused note, in client coordinates.
 * Returns the note's viewport container alongside the rect so callers can
 * relate the caret to the canvas bounds. An active caret inside this note is
 * the only case that produces a result.
 */
function caretSelectionForNode(
  id: string,
): { rect: DOMRect; container: HTMLElement } | null {
  if (typeof window === 'undefined') return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.isContentEditable) return null;
  const nodeElement = active.closest('.react-flow__node');
  if (!nodeElement || nodeElement.getAttribute('data-id') !== id) return null;
  const container = nodeElement.closest('.react-flow');
  if (!(container instanceof HTMLElement)) return null;

  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  // Ctrl+A and dragged text selections intentionally span content. Moving the
  // canvas while a multi-character selection is being built makes the
  // selection jump, so only follow a collapsed caret.
  if (!selection.isCollapsed) return null;

  let rect: DOMRect | null = null;
  const focusNode = selection.focusNode;
  if (focusNode && !nodeElement.contains(focusNode)) return null;
  if (focusNode) {
    try {
      const caret = document.createRange();
      caret.setStart(focusNode, selection.focusOffset);
      caret.collapse(true);
      // A collapsed caret in a just-inserted empty paragraph can report no
      // client rects at all. Its bounding rect is then (0, 0, 0, 0), which must
      // not be mistaken for a caret above the canvas or the viewport would
      // jump as soon as Enter is pressed.
      if (caret.getClientRects().length > 0) rect = caret.getBoundingClientRect();
    } catch {
      rect = null;
    }
  }
  // Fall back to the selection range when the collapsed caret has no usable
  // rectangle (an empty paragraph can report a zero rect in some browsers).
  if (!rect) {
    if (selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (range.getClientRects().length === 0) return null;
    rect = range.getBoundingClientRect();
  }
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) return null;
  // An all-zero rect is a missing measurement, not the top-left of the canvas.
  if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) return null;

  return { rect, container };
}

/**
 * Returns the vertical viewport shift (in flow units) needed to keep the
 * focused collapsed caret inside the canvas. Positive values move the content
 * up. The caret itself is measured in screen coordinates, so the shift is
 * divided by the zoom.
 */
function caretShiftForNode(id: string, zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 0;
  const caret = caretSelectionForNode(id);
  if (!caret) return 0;
  const { rect, container } = caret;

  const containerRect = container.getBoundingClientRect();
  const safeTop = containerRect.top + CARET_VIEWPORT_MARGIN;
  const safeBottom = containerRect.bottom - CARET_VIEWPORT_MARGIN;
  if (rect.top < safeTop) return (rect.top - safeTop) / zoom;
  if (rect.bottom > safeBottom) return (rect.bottom - safeBottom) / zoom;
  return 0;
}

/**
 * The active-note outline is drawn on the note card, so its rect is the
 * authoritative edge used by the edge-triggered toolbar.
 */
function findActiveNoteCard(
  container: HTMLElement,
  noteId: string,
): HTMLElement | null {
  const cards = container.querySelectorAll<HTMLElement>(
    '.react-flow__node-note .note-card.is-active',
  );
  for (const card of cards) {
    const node = card.closest<HTMLElement>('.react-flow__node');
    if (node?.dataset.id === noteId) return card;
  }
  return null;
}

function edgeSideForPoint(
  rect: DOMRect,
  x: number,
  y: number,
): EdgeToolbarSide | null {
  if (y < rect.top || y > rect.bottom) return null;
  // Trigger when mouse is OUTSIDE the note edges (no threshold band)
  if (x < rect.left) return 'left';
  if (x > rect.right) return 'right';
  return null;
}

/**
 * Keeps the toolbar alive while the pointer travels from the outside edge,
 * across the note edge, to the toolbar sitting just inside.
 * The note's whole vertical edge is included so a tall note does not lose
 * its toolbar while the pointer moves along it.
 */
function edgeToolbarRetainsPoint(
  rect: DOMRect,
  side: EdgeToolbarSide,
  toolbarRect: DOMRect | null,
  x: number,
  y: number,
): boolean {
  const top = Math.min(
    rect.top,
    toolbarRect?.top ?? rect.top - TOOLBAR_HALF_HEIGHT,
  );
  const bottom = Math.max(
    rect.bottom,
    toolbarRect?.bottom ?? rect.bottom + TOOLBAR_HALF_HEIGHT,
  );
  if (
    y < top - EDGE_TOOLBAR_OUTSIDE_PX ||
    y > bottom + EDGE_TOOLBAR_OUTSIDE_PX
  ) {
    return false;
  }
  if (side === 'right') {
    // The toolbar sits just INSIDE the right edge, so the corridor runs from
    // slightly outside the edge to just past the toolbar's inner side.
    const toolbarLeft =
      toolbarRect?.left ?? rect.right - TOOLBAR_WIDTH - EDGE_TOOLBAR_GAP;
    return (
      x >= toolbarLeft - EDGE_TOOLBAR_OUTSIDE_PX &&
      x <= rect.right + EDGE_TOOLBAR_OUTSIDE_PX
    );
  }
  // Left side mirrors it: from slightly outside the edge to past the toolbar.
  const toolbarRight =
    toolbarRect?.right ?? rect.left + TOOLBAR_WIDTH + EDGE_TOOLBAR_GAP;
  return (
    x <= toolbarRight + EDGE_TOOLBAR_OUTSIDE_PX &&
    x >= rect.left - EDGE_TOOLBAR_OUTSIDE_PX
  );
}

interface NoteNodeData extends Record<string, unknown> {
  note: Note;
  fontSize: number;
  leftPadding: number;
  autosaveDelayMs: number;
  defaultNoteWidth: number;
  active: boolean;
  editing: boolean;
  resizing: boolean;
  discardWhenEmpty: boolean;
  insertion: NoteInsertion | null;
  onUpdateNote: (
    id: string,
    patch: NotePatch,
    options?: UpdateNoteOptions,
  ) => Promise<Note>;
  onNoteSaveStatusChange: (noteId: string, pending: boolean) => void;
  onInsertionApplied: (nonce: number) => void;
  onNoteAction: (noteId: string, action: NoteCardAction) => void;
  onActivate: (noteId: string) => void;
  onBeginEdit: (noteId: string, options?: BeginEditOptions) => void;
  onBeginResize: (noteId: string) => void;
  onEndResize: (noteId: string) => void;
  onEditorReady: (noteId: string, editor: Editor | null) => void;
  onDiscardEmpty: (noteId: string) => void;
  onInsertSelection: () => void;
  /** Reuses the single-click note zoom, optionally around a focal point. */
  onZoomNote: (noteId: string, anchor?: EditAnchor) => void;
  onLayoutChange: (noteId: string, layout: NoteLayout) => void;
  /** Latest in-memory content for copy/download while an edit session is open. */
  getLiveContent: (noteId: string) => NoteContentSnapshot | null;
  onRegisterLiveContent: (
    noteId: string,
    getter: (() => NoteContentSnapshot) | null,
  ) => void;
  /**
   * The single-click zoom level set for this note, or null when it was not
   * focused that way. While editing at exactly that zoom the always-on toolbar
   * is replaced by the edge-triggered one.
   */
  singleClickFocusZoom: number | null;
}

type NoteCanvasNode = Node<NoteNodeData, 'note'>;

function noteWidthIsLocked(layout: NoteLayout | undefined): boolean {
  // Older manually resized elements predate the explicit width flag.
  return layout?.widthLocked ?? layout?.heightLocked ?? false;
}

function sameLayout(a: NoteLayout, b: NoteLayout): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.zIndex === b.zIndex &&
    Boolean(a.heightLocked) === Boolean(b.heightLocked) &&
    Boolean(a.widthLocked) === Boolean(b.widthLocked)
  );
}

function sameGuides(a: AlignmentGuide[], b: AlignmentGuide[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every(
    (guide, index) =>
      guide.axis === b[index].axis &&
      guide.position === b[index].position &&
      guide.from === b[index].from &&
      guide.to === b[index].to,
  );
}

interface CanvasViewProps {
  canvas: Canvas;
  notes: Note[];
  settings: AppSettings;
  activeNoteId: string | null;
  insertion: NoteInsertion | null;
  revealRequest: {
    noteId: string;
    nonce: number;
    /** The vertical point the viewport should center on. */
    verticalAnchor?: 'center' | 'top';
  } | null;
  editRequest: {
    noteId: string;
    nonce: number;
    zoom?: boolean;
    anchor?: { x: number; y: number };
  } | null;
  searchOpen: boolean;
  onSearchClose: () => void;
  discardEmptyNoteIds: Set<string>;
  onUpdateNote: (
    id: string,
    patch: NotePatch,
    options?: UpdateNoteOptions,
  ) => Promise<Note>;
  onNoteSaveStatusChange: (noteId: string, pending: boolean) => void;
  onInsertSelection: () => void;
  onInsertionApplied: (nonce: number) => void;
  onNoteAction: (noteId: string, action: NoteCardAction) => void;
  onDeleteNotes: (noteIds: string[]) => void;
  onActivate: (noteId: string) => void;
  onAddNote: () => void;
  onCanvasImage: (file: File, position: { x: number; y: number }) => void;
  onCanvasText: (
    text: string,
    position: { x: number; y: number },
    html?: string,
  ) => void;
  onCanvasEmptyNote: (
    position: { x: number; y: number },
    options?: { anchor?: { x: number; y: number } },
  ) => void;
  onDiscardEmptyNote: (noteId: string) => void;
  onDeselectNote: () => void;
  onViewportChange: (canvasId: string, viewport: Viewport) => void;
  onNoteLayoutChange: (noteId: string, layout: NoteLayout) => void;
}

export function CanvasView(props: CanvasViewProps) {
  return (
    <ReactFlowProvider>
      <CanvasSurface {...props} />
    </ReactFlowProvider>
  );
}

function CanvasSurface({
  canvas,
  notes,
  settings,
  activeNoteId,
  insertion,
  revealRequest,
  editRequest,
  searchOpen,
  onSearchClose,
  discardEmptyNoteIds,
  onUpdateNote,
  onNoteSaveStatusChange,
  onInsertSelection,
  onInsertionApplied,
  onNoteAction,
  onDeleteNotes,
  onActivate,
  onAddNote,
  onCanvasImage,
  onCanvasText,
  onCanvasEmptyNote,
  onDiscardEmptyNote,
  onDeselectNote,
  onViewportChange,
  onNoteLayoutChange,
}: CanvasViewProps) {
  const [nodes, setNodes, onNodesChange] = useNodesState<NoteCanvasNode>([]);
  const { notify } = useToast();
  const [selectionInProgress, setSelectionInProgress] = useState(false);
  const [batchExporting, setBatchExporting] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [resizingNoteId, setResizingNoteId] = useState<string | null>(null);
  const [hoveredNoteId, setHoveredNoteId] = useState<string | null>(null);
  const [titlePanelEditing, setTitlePanelEditing] = useState(false);
  const {
    getNode,
    getNodes,
    getViewport,
    getZoom,
    screenToFlowPosition,
    setCenter,
    setViewport,
  } = useReactFlow<NoteCanvasNode>();
  const canvasWidth = useStore((state) => state.width);
  const canvasHeight = useStore((state) => state.height);
  const canvasZoom = useStore((state) => state.transform[2]);

  const nodeTypes = useMemo(() => ({ note: NoteNode }), []);
  const canvasRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef({ x: 0, y: 0, inside: false });
  // Where the current press started. A text-selection drag that begins inside
  // a note and ends over the empty pane produces a click on the pane; that
  // gesture must not deselect the element.
  const pressOriginRef = useRef<{ insideNote: boolean } | null>(null);
  const lastCanvasIdRef = useRef<string | null>(null);
  const editZoomTimerRef = useRef<number | null>(null);
  const hoverHideTimerRef = useRef<number | null>(null);
  const titlePanelEditingRef = useRef(false);
  const titlePanelHoveredRef = useRef(false);
  const handledEditRequestRef = useRef(0);
  // The zoom and note established by single-click focus. Horizontal sticky
  // centering is available only at exactly that zoom level.
  const focusZoomRef = useRef<{ noteId: string; zoom: number } | null>(null);
  // A reactive mirror of `focusZoomRef` so the node tree and the edge toolbar
  // re-evaluate when a single click establishes the note's zoom level.
  const [singleClickFocus, setSingleClickFocus] = useState<{
    noteId: string;
    zoom: number;
  } | null>(null);
  // The edge-triggered toolbar is mounted only while a note edge is hovered.
  const [edgeToolbar, setEdgeToolbar] = useState<{
    noteId: string;
    side: EdgeToolbarSide;
  } | null>(null);
  // The toolbar lingers briefly to play its exit fade after a grace-period
  // dismissal. Immediate dismissals skip straight to unmounting.
  const [edgeToolbarClosing, setEdgeToolbarClosing] = useState(false);
  const edgeToolbarRef = useRef<HTMLDivElement>(null);
  const edgeToolbarHideTimerRef = useRef<number | null>(null);
  const edgeToolbarCloseTimerRef = useRef<number | null>(null);
  const edgeToolbarSideRef = useRef<EdgeToolbarSide | null>(null);
  const edgeToolbarNoteIdRef = useRef<string | null>(null);
  // Screen-space geometry captured from the note card and canvas. Kept in a
  // ref and applied imperatively so pointer movement never re-renders the
  // whole canvas surface. `crossingY` is the client Y where the pointer first
  // crossed the edge, so the toolbar appears at that exact height.
  const edgeToolbarAnchorRef = useRef<{
    cardRect: DOMRect;
    canvasRect: DOMRect;
    crossingY: number;
  } | null>(null);
  const horizontalSnapGestureRef = useRef(false);
  // True while a text-selection drag is panning the canvas. Those per-frame
  // pans are transient; only the final viewport is persisted.
  const selectionScrollActiveRef = useRef(false);
  const editorsRef = useRef(new Map<string, Editor>());
  const liveContentRef = useRef(new Map<string, () => NoteContentSnapshot>());
  const pendingLayoutsRef = useRef(new Map<string, NoteLayout>());
  // Alignment snapping is resolved per drag frame from the raw pointer position.
  // The locks keep a snap engaged while the element is inside the release zone.
  const snapLockRef = useRef<{ x: AxisLock | null; y: AxisLock | null }>({
    x: null,
    y: null,
  });
  const [snapGuides, setSnapGuides] = useState<AlignmentGuide[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<CanvasSearchMatch[]>([]);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchFocusRequestRef = useRef(0);
  // Search moves the viewport on every result. Persisting those moves would
  // update workspace/canvas state while the search input is still being typed.
  const searchViewportMoveAtRef = useRef(0);
  const lastSearchQueryRef = useRef('');
  const viewportInteractedAtRef = useRef(0);
  // The search scanner reads rendered note text. `updatedAt` and the content
  // lengths only change when a note really changes, unlike the notes array,
  // which can be recreated by viewport/layout state updates.
  const searchSourceKey = useMemo(
    () =>
      notes
        .map(
          (note) =>
            `${note.id}:${note.updatedAt}:${note.contentText?.length ?? 0}:${
              note.contentHtml?.length ?? 0
            }`,
        )
        .join('\u0000'),
    [notes],
  );

  const hoveredNote = hoveredNoteId
    ? notes.find((note) => note.id === hoveredNoteId) ?? null
    : null;
  const activeNote = activeNoteId
    ? notes.find((note) => note.id === activeNoteId) ?? null
    : null;
  const titlePanelNote =
    hoveredNote &&
    hoveredNote.id !== activeNoteId &&
    hoveredNote.id !== editingNoteId &&
    (titlePanelEditing || canvasZoom <= TITLE_PANEL_MAX_ZOOM)
      ? hoveredNote
      : null;
  const titlePanelVisible = Boolean(titlePanelNote);

  // React Flow owns the selected flags for marquee and Ctrl-click selection.
  // Deriving everything else from that single source keeps gestures, visuals,
  // and the batch download list in sync.
  const selectedNodeIds = useMemo(
    () => nodes.filter((node) => node.selected).map((node) => node.id),
    [nodes],
  );
  const selectedNodeIdSet = useMemo(
    () => new Set(selectedNodeIds),
    [selectedNodeIds],
  );
  const selectedNotes = useMemo(
    () => notes.filter((note) => selectedNodeIdSet.has(note.id)),
    [notes, selectedNodeIdSet],
  );
  const multiSelectionActive = selectedNodeIds.length >= 2;
  const showMultiSelectionToolbar =
    multiSelectionActive && !selectionInProgress && !searchOpen;

  const clearNodeSelection = useCallback(() => {
    setNodes((current) => {
      if (!current.some((node) => node.selected)) return current;
      return current.map((node) =>
        node.selected ? { ...node, selected: false } : node,
      );
    });
  }, [setNodes]);


  // The edge toolbar is reserved for the note a single click focused. Any
  // other zoom level (manual zoom, fit-to-canvas, search navigation) keeps it
  // disabled, as does leaving the note's edit session.
  const singleClickFocusActive = Boolean(
    activeNoteId &&
      singleClickFocus &&
      singleClickFocus.noteId === activeNoteId &&
      Math.abs(canvasZoom - singleClickFocus.zoom) < 0.001,
  );
  const edgeToolbarEnabled =
    singleClickFocusActive && editingNoteId === activeNoteId;

  const clearEdgeToolbarHide = useCallback(() => {
    if (edgeToolbarHideTimerRef.current === null) return;
    window.clearTimeout(edgeToolbarHideTimerRef.current);
    edgeToolbarHideTimerRef.current = null;
  }, []);

  const clearEdgeToolbarClose = useCallback(() => {
    if (edgeToolbarCloseTimerRef.current === null) return;
    window.clearTimeout(edgeToolbarCloseTimerRef.current);
    edgeToolbarCloseTimerRef.current = null;
  }, []);

  /** Drops the toolbar immediately, cancelling any pending exit fade. */
  const hideEdgeToolbar = useCallback(() => {
    clearEdgeToolbarHide();
    clearEdgeToolbarClose();
    edgeToolbarSideRef.current = null;
    edgeToolbarNoteIdRef.current = null;
    edgeToolbarAnchorRef.current = null;
    setEdgeToolbarClosing(false);
    setEdgeToolbar((current) => (current === null ? current : null));
  }, [clearEdgeToolbarClose, clearEdgeToolbarHide]);

  /** Plays the short exit fade, then unmounts the toolbar. */
  const fadeOutEdgeToolbar = useCallback(() => {
    clearEdgeToolbarHide();
    edgeToolbarSideRef.current = null;
    edgeToolbarNoteIdRef.current = null;
    edgeToolbarAnchorRef.current = null;
    if (!edgeToolbarRef.current) {
      hideEdgeToolbar();
      return;
    }
    clearEdgeToolbarClose();
    setEdgeToolbarClosing(true);
    edgeToolbarCloseTimerRef.current = window.setTimeout(() => {
      edgeToolbarCloseTimerRef.current = null;
      setEdgeToolbarClosing(false);
      setEdgeToolbar(null);
    }, EDGE_TOOLBAR_EXIT_MS);
  }, [clearEdgeToolbarClose, clearEdgeToolbarHide, hideEdgeToolbar]);

  const scheduleEdgeToolbarHide = useCallback(() => {
    if (edgeToolbarSideRef.current === null) return;
    clearEdgeToolbarHide();
    edgeToolbarHideTimerRef.current = window.setTimeout(() => {
      edgeToolbarHideTimerRef.current = null;
      fadeOutEdgeToolbar();
    }, EDGE_TOOLBAR_HIDE_DELAY_MS);
  }, [clearEdgeToolbarHide, fadeOutEdgeToolbar]);

  /**
   * Positions the floating toolbar from the note's real client rect. Reading
   * the rect (rather than recomputing flow coordinates) keeps the toolbar
   * aligned with the rendered note at any zoom level.
   */
  const applyEdgeToolbarPosition = useCallback(() => {
    const toolbar = edgeToolbarRef.current;
    const anchor = edgeToolbarAnchorRef.current;
    const side = edgeToolbarSideRef.current;
    if (!toolbar || !anchor || !side) return;

    const { cardRect, canvasRect, crossingY } = anchor;
    const toolbarWidth = toolbar.offsetWidth || TOOLBAR_WIDTH;
    const toolbarHeight = toolbar.offsetHeight || TOOLBAR_HALF_HEIGHT * 2;
    const halfHeight = Math.max(1, toolbarHeight / 2);
    // The toolbar is centered on the height where the pointer crossed the
    // edge, clamped so it can never leave the canvas at the top or bottom.
    let localY = Math.min(
      Math.max(halfHeight, crossingY - canvasRect.top),
      Math.max(halfHeight, canvasRect.height - halfHeight),
    );
    // Inside the note: toolbar hugs the left/right outline.
    const localX =
      side === 'right'
        ? cardRect.right - canvasRect.left - TOOLBAR_WIDTH - EDGE_TOOLBAR_GAP
        : cardRect.left - canvasRect.left + TOOLBAR_WIDTH + EDGE_TOOLBAR_GAP;

    // The Insert selected text and Fit canvas to view controls share the
    // top-right canvas panel. Keep the whole edge triggerable, but when the
    // centered position would cover that panel, slide the toolbar just below
    // it. Every other position keeps the existing behavior.
    const controls = canvasRef.current?.querySelector<HTMLElement>(
      '.canvas-fit-panel',
    );
    if (controls) {
      const controlsRect = controls.getBoundingClientRect();
      const toolbarLeft =
        canvasRect.left + localX - (side === 'left' ? toolbarWidth : 0);
      const toolbarTop = canvasRect.top + localY - halfHeight;
      const overlapsControls =
        toolbarLeft < controlsRect.right &&
        toolbarLeft + toolbarWidth > controlsRect.left &&
        toolbarTop < controlsRect.bottom &&
        toolbarTop + toolbarHeight > controlsRect.top;
      if (overlapsControls) {
        const belowControls =
          controlsRect.bottom - canvasRect.top + EDGE_TOOLBAR_GAP + halfHeight;
        localY = Math.min(
          Math.max(halfHeight, belowControls),
          Math.max(halfHeight, canvasRect.height - halfHeight),
        );
      }
    }

    toolbar.style.transform =
      side === 'right'
        ? `translate(${localX}px, ${localY}px) translateY(-50%)`
        : `translate(${localX}px, ${localY}px) translate(-100%, -50%)`;
  }, []);

  const showEdgeToolbar = useCallback(
    (
      side: EdgeToolbarSide,
      cardRect: DOMRect,
      canvasRect: DOMRect,
      crossingY: number,
    ) => {
      if (!activeNoteId) return;
      // Returning while the exit fade is playing cancels it and keeps the
      // toolbar on screen instead of letting it vanish under the pointer.
      if (edgeToolbarClosing) {
        clearEdgeToolbarClose();
        setEdgeToolbarClosing(false);
      }
      const alreadyShown =
        edgeToolbarSideRef.current === side &&
        edgeToolbarNoteIdRef.current === activeNoteId;
      // Keep the height captured at the crossing; only a fresh appearance
      // picks up a new height from the pointer.
      const anchorY =
        alreadyShown && edgeToolbarAnchorRef.current
          ? edgeToolbarAnchorRef.current.crossingY
          : crossingY;
      edgeToolbarAnchorRef.current = { cardRect, canvasRect, crossingY: anchorY };
      if (alreadyShown) {
        applyEdgeToolbarPosition();
        return;
      }
      edgeToolbarSideRef.current = side;
      edgeToolbarNoteIdRef.current = activeNoteId;
      setEdgeToolbar({ noteId: activeNoteId, side });
    },
    [activeNoteId, applyEdgeToolbarPosition, clearEdgeToolbarClose, edgeToolbarClosing],
  );

  const handleEdgeToolbarPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!edgeToolbarEnabled || !activeNoteId) return;
      const container = canvasRef.current;
      if (!container) return;
      const card = findActiveNoteCard(container, activeNoteId);
      if (!card) return;

      const rect = card.getBoundingClientRect();
      const canvasRect = container.getBoundingClientRect();
      const x = event.clientX;
      const y = event.clientY;
      const currentSide = edgeToolbarSideRef.current;

      if (currentSide) {
        const toolbarRect =
          edgeToolbarRef.current?.getBoundingClientRect() ?? null;
        if (edgeToolbarRetainsPoint(rect, currentSide, toolbarRect, x, y)) {
          clearEdgeToolbarHide();
          // Keep the original crossing height while the toolbar is shown.
          const crossingY = edgeToolbarAnchorRef.current?.crossingY ?? y;
          edgeToolbarAnchorRef.current = { cardRect: rect, canvasRect, crossingY };
          applyEdgeToolbarPosition();
          return;
        }
        // The pointer left the edge/toolbar corridor. Give it a brief grace
        // period so a diagonal trip back does not flicker the toolbar.
        scheduleEdgeToolbarHide();
      }

      // Revealing the toolbar during a press would interfere with text
      // selection and note dragging.
      if (event.buttons !== 0) return;

      const side = edgeSideForPoint(rect, x, y);
      if (!side) return;
      // Note must be wide enough to fit the toolbar inside
      const noteWidth = rect.right - rect.left;
      if (noteWidth < TOOLBAR_WIDTH + EDGE_TOOLBAR_GAP * 2) return;

      clearEdgeToolbarHide();
      // Anchor the toolbar at the exact height the pointer crossed the edge.
      showEdgeToolbar(side, rect, canvasRect, y);
    },
    [
      activeNoteId,
      applyEdgeToolbarPosition,
      clearEdgeToolbarHide,
      edgeToolbarEnabled,
      scheduleEdgeToolbarHide,
      showEdgeToolbar,
    ],
  );

  useLayoutEffect(() => {
    if (!edgeToolbar) return;
    applyEdgeToolbarPosition();
  }, [edgeToolbar, applyEdgeToolbarPosition]);

  useEffect(() => {
    if (edgeToolbarEnabled) return;
    hideEdgeToolbar();
  }, [edgeToolbarEnabled, hideEdgeToolbar]);

  useEffect(
    () => () => {
      clearEdgeToolbarHide();
      clearEdgeToolbarClose();
    },
    [clearEdgeToolbarClose, clearEdgeToolbarHide],
  );

  useEffect(() => {
    const handleWindowBlur = () => hideEdgeToolbar();
    window.addEventListener('blur', handleWindowBlur);
    return () => window.removeEventListener('blur', handleWindowBlur);
  }, [hideEdgeToolbar]);

  // Clicking anywhere other than the toolbar dismisses it immediately. The
  // listener runs in the capture phase so it also clears the toolbar before a
  // click that moves the caret or changes the selection.
  useEffect(() => {
    const handleDocumentPointerDown = (event: PointerEvent) => {
      if (edgeToolbarSideRef.current === null) return;
      const target = event.target;
      if (target instanceof Node && edgeToolbarRef.current?.contains(target)) return;
      // The download menu renders in a portal outside the toolbar; a click on
      // one of its items must still run instead of unmounting the toolbar.
      if (target instanceof Element && target.closest('.action-menu')) return;
      hideEdgeToolbar();
    };
    document.addEventListener('pointerdown', handleDocumentPointerDown, true);
    return () =>
      document.removeEventListener('pointerdown', handleDocumentPointerDown, true);
  }, [hideEdgeToolbar]);

  const clearEditZoomTimer = useCallback(() => {
    if (editZoomTimerRef.current === null) return;
    window.clearTimeout(editZoomTimerRef.current);
    editZoomTimerRef.current = null;
  }, []);

  const clearHoverHideTimer = useCallback(() => {
    if (hoverHideTimerRef.current === null) return;
    window.clearTimeout(hoverHideTimerRef.current);
    hoverHideTimerRef.current = null;
  }, []);

  const scheduleTitlePanelHide = useCallback(
    (delay = TITLE_PANEL_HIDE_DELAY_MS) => {
      if (titlePanelEditingRef.current || titlePanelHoveredRef.current) return;
      clearHoverHideTimer();
      hoverHideTimerRef.current = window.setTimeout(() => {
        hoverHideTimerRef.current = null;
        if (!titlePanelEditingRef.current && !titlePanelHoveredRef.current) {
          setHoveredNoteId(null);
        }
      }, delay);
    },
    [clearHoverHideTimer],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      handleEdgeToolbarPointerMove(event);
      const previousY = pointerRef.current.inside ? pointerRef.current.y : null;
      pointerRef.current = { x: event.clientX, y: event.clientY, inside: true };
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.canvas-note-title-panel')) {
        clearHoverHideTimer();
        return;
      }
      // While the panel is being edited, keep it pinned to the same note no
      // matter what the pointer passes over.
      if (titlePanelEditingRef.current) return;
      const noteId =
        target.closest<HTMLElement>('.react-flow__node-note')?.dataset.id ?? null;
      if (!noteId) {
        const canvasTop = canvasRef.current?.getBoundingClientRect().top ?? 0;
        const inPanelZone =
          event.clientY - canvasTop <= TITLE_PANEL_HOVER_ZONE;
        if (inPanelZone) {
          // The pointer is over the panel's strip; keep it available.
          clearHoverHideTimer();
        } else if (previousY !== null && event.clientY < previousY) {
          // Moving upward toward the fixed panel: allow a longer grace period,
          // but still hide if the pointer stops before reaching the strip.
          scheduleTitlePanelHide(TITLE_PANEL_TRAVEL_TIMEOUT_MS);
        } else {
          scheduleTitlePanelHide();
        }
        return;
      }
      clearHoverHideTimer();
      if (
        canvasZoom > TITLE_PANEL_MAX_ZOOM ||
        noteId === activeNoteId ||
        noteId === editingNoteId
      ) {
        if (!titlePanelEditingRef.current) setHoveredNoteId(null);
        return;
      }
      setHoveredNoteId((current) => (current === noteId ? current : noteId));
    },
    [
      activeNoteId,
      canvasZoom,
      clearHoverHideTimer,
      editingNoteId,
      handleEdgeToolbarPointerMove,
      scheduleTitlePanelHide,
    ],
  );

  const handleTitlePanelPointerEnter = useCallback(() => {
    titlePanelHoveredRef.current = true;
    clearHoverHideTimer();
  }, [clearHoverHideTimer]);

  const handleTitlePanelPointerLeave = useCallback(() => {
    titlePanelHoveredRef.current = false;
    scheduleTitlePanelHide();
  }, [scheduleTitlePanelHide]);

  const handleTitlePanelEditingChange = useCallback(
    (editing: boolean) => {
      titlePanelEditingRef.current = editing;
      setTitlePanelEditing(editing);
      if (editing) {
        clearHoverHideTimer();
      } else if (!titlePanelHoveredRef.current) {
        scheduleTitlePanelHide();
      }
    },
    [clearHoverHideTimer, scheduleTitlePanelHide],
  );

  const focusNote = useCallback(
    (noteId: string, anchor?: EditAnchor) => {
      const note = notes.find((item) => item.id === noteId);
      const node = getNode(noteId);
      const layout = note?.layout ?? defaultNoteLayout(0, settings.defaultNoteWidth);
      const width = Math.max(
        1,
        Number(
          node?.measured?.width ??
            node?.width ??
            layout.width ??
            settings.defaultNoteWidth,
        ),
      );
      const height = Math.max(
        1,
        Number(node?.measured?.height ?? node?.height ?? layout.height ?? 340),
      );
      const canvasRect = canvasRef.current?.getBoundingClientRect();
      const viewportWidth = canvasWidth > 0 ? canvasWidth : canvasRect?.width ?? 0;
      const viewportHeight = canvasHeight > 0 ? canvasHeight : canvasRect?.height ?? 0;
      const responsiveZoom =
        viewportWidth > 0 && viewportHeight > 0
          ? focusZoomForElement(width, viewportWidth, viewportHeight)
          : 1;
      const zoomMultiplier = Math.min(
        SINGLE_CLICK_ZOOM_MAX,
        Math.max(SINGLE_CLICK_ZOOM_MIN, settings.singleClickZoom),
      );
      const zoom = Math.min(
        FOCUS_ZOOM_MAX,
        Math.max(FOCUS_ZOOM_MIN, responsiveZoom * zoomMultiplier),
      );
      // Remember the exact single-click level so panning can restore the same
      // horizontal centering later without affecting any other zoom.
      focusZoomRef.current = { noteId, zoom };
      setSingleClickFocus({ noteId, zoom });
      if (anchor) {
        if (canvasRect && viewportWidth > 0) {
          const flowPoint = screenToFlowPosition(anchor);
          const screenY = anchor.y - canvasRect.top;
          const elementCenterX = (node?.position.x ?? layout.x) + width / 2;
          // Follow the clicked line vertically, but always center the whole
          // element horizontally. This gives equal left and right space no
          // matter which part of a wide or tall element was clicked.
          const nextViewport = {
            x: viewportWidth / 2 - elementCenterX * zoom,
            y: screenY - flowPoint.y * zoom,
            zoom,
          };
          if (
            Number.isFinite(nextViewport.x) &&
            Number.isFinite(nextViewport.y) &&
            Number.isFinite(nextViewport.zoom)
          ) {
            void setViewport(nextViewport, { duration: 320 });
            return;
          }
        }
      }
      const x = (node?.position.x ?? layout.x) + width / 2;
      const y = (node?.position.y ?? layout.y) + height / 2;
      void setCenter(x, y, { zoom, duration: 320 });
    },
    [
      canvasHeight,
      canvasWidth,
      getNode,
      notes,
      screenToFlowPosition,
      setCenter,
      setViewport,
      settings.defaultNoteWidth,
      settings.singleClickZoom,
    ],
  );

  // Node data captures callbacks when the node tree is rebuilt, so route the
  // toolbar zoom through a ref to always use the latest single-click focus.
  const focusNoteRef = useRef(focusNote);
  focusNoteRef.current = focusNote;
  const handleZoomNote = useCallback((noteId: string, anchor?: EditAnchor) => {
    focusNoteRef.current(noteId, anchor);
  }, []);

  /**
   * The edge toolbar's zoom action reuses the single-click focus. It prefers
   * the caret while editing and falls back to the toolbar's own position so
   * the zoom keeps the area the user is looking at.
   */
  const handleEdgeToolbarZoom = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (!activeNoteId) return;
      // The zoom recenters the note, so the edge placement no longer applies.
      hideEdgeToolbar();
      const caret = caretSelectionForNode(activeNoteId);
      if (caret) {
        handleZoomNote(activeNoteId, {
          x: caret.rect.left + caret.rect.width / 2,
          y: caret.rect.top + caret.rect.height / 2,
        });
        return;
      }
      const toolbar = event.currentTarget.closest('.note-anchored-toolbar');
      const toolbarRect =
        toolbar instanceof HTMLElement ? toolbar.getBoundingClientRect() : null;
      if (toolbarRect && toolbarRect.height > 0) {
        handleZoomNote(activeNoteId, {
          x: toolbarRect.left + toolbarRect.width / 2,
          y: toolbarRect.top + toolbarRect.height / 2,
        });
        return;
      }
      handleZoomNote(activeNoteId);
    },
    [activeNoteId, handleZoomNote, hideEdgeToolbar],
  );

  const focusSearchMatch = useCallback(
    (match: CanvasSearchMatch) => {
      const canvasElement = canvasRef.current;
      if (!canvasElement) return;
      const requestId = searchFocusRequestRef.current + 1;
      searchFocusRequestRef.current = requestId;
      const note = notes.find((item) => item.id === match.noteId);
      const node = getNode(match.noteId);
      const layout = note?.layout ?? defaultNoteLayout(0, settings.defaultNoteWidth);
      const elementWidth = Math.max(
        1,
        Number(
          node?.measured?.width ??
            node?.width ??
            layout.width ??
            settings.defaultNoteWidth,
        ),
      );
      const canvasRect = canvasElement.getBoundingClientRect();
      const viewportWidth = canvasWidth > 0 ? canvasWidth : canvasRect.width;
      const viewportHeight = canvasHeight > 0 ? canvasHeight : canvasRect.height;
      if (viewportWidth <= 0 || viewportHeight <= 0) return;

      // Wait for the latest canvas frame before measuring and moving the
      // viewport to the highlighted word.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          // A newer query or navigation request has superseded this one.
          if (searchFocusRequestRef.current !== requestId) return;
          if (!match.range.startContainer.isConnected) return;
          const rect = match.range.getBoundingClientRect();
          if (
            !Number.isFinite(rect.left) ||
            !Number.isFinite(rect.top) ||
            (rect.width === 0 && rect.height === 0)
          ) {
            return;
          }
          const flowPoint = screenToFlowPosition({
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          });
          const desiredZoom = focusZoomForElement(
            elementWidth,
            viewportWidth,
            viewportHeight,
          );
          const zoom = Math.min(
            FOCUS_ZOOM_MAX,
            Math.max(getZoom(), desiredZoom),
          );
          if (!Number.isFinite(flowPoint.x) || !Number.isFinite(flowPoint.y)) return;
          searchViewportMoveAtRef.current = performance.now();
          void setViewport(
            {
              x: viewportWidth / 2 - flowPoint.x * zoom,
              y: viewportHeight / 2 - flowPoint.y * zoom,
              zoom,
            },
            { duration: 280 },
          );
        });
      });
    },
    [
      canvasHeight,
      canvasWidth,
      getNode,
      getZoom,
      notes,
      screenToFlowPosition,
      setViewport,
      settings.defaultNoteWidth,
    ],
  );

  const focusSearchMatchRef = useRef(focusSearchMatch);
  focusSearchMatchRef.current = focusSearchMatch;

  const handleFitCanvas = useCallback(() => {
    if (nodes.length === 0 || canvasWidth <= 0 || canvasHeight <= 0) return;
    const bounds = getNodesBounds(nodes);
    if (
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y) ||
      !Number.isFinite(bounds.width) ||
      !Number.isFinite(bounds.height) ||
      bounds.width <= 0 ||
      bounds.height <= 0
    ) {
      return;
    }
    const fitted = getViewportForBounds(
      bounds,
      canvasWidth,
      canvasHeight,
      CANVAS_MIN_ZOOM,
      CANVAS_MAX_ZOOM,
      0.16,
    );
    if (!Number.isFinite(fitted.zoom)) return;
    const zoom = Math.min(
      CANVAS_MAX_ZOOM,
      Math.max(CANVAS_MIN_ZOOM, fitted.zoom),
    );
    // Center the bounding box of the actual elements, not the canvas origin.
    const centerFlowX = bounds.x + bounds.width / 2;
    const centerFlowY = bounds.y + bounds.height / 2;
    void setViewport(
      {
        x: canvasWidth / 2 - centerFlowX * zoom,
        y: canvasHeight / 2 - centerFlowY * zoom,
        zoom,
      },
      { duration: 300 },
    );
  }, [canvasHeight, canvasWidth, nodes, setViewport]);

  // When the active note is too wide for either side, its full toolbar is
  // hidden and the single insert action moves into the top-right fit panel,
  // occupying the slot the canvas options menu used to have.
  const compactInsertVisible = useStore((state) => {
    if (!activeNoteId) return false;
    const node = state.nodeLookup.get(activeNoteId);
    if (!node) return false;
    const zoom = state.transform[2];
    const nodeWidth = Number(
      node.measured?.width ??
        node.width ??
        node.style?.width ??
        settings.defaultNoteWidth,
    );
    const nodeHeight = Number(
      node.measured?.height ?? node.height ?? node.style?.height ?? 340,
    );
    if (!Number.isFinite(nodeWidth) || !Number.isFinite(nodeHeight)) return false;
    const screenX = node.internals.positionAbsolute.x * zoom + state.transform[0];
    const screenY = node.internals.positionAbsolute.y * zoom + state.transform[1];
    const visible =
      screenX + nodeWidth * zoom > 0 &&
      screenX < state.width &&
      screenY + nodeHeight * zoom > 0 &&
      screenY < state.height;
    const elementRight = screenX + nodeWidth * zoom;
    const fitsRight = state.width - elementRight >= TOOLBAR_WIDTH + TOOLBAR_GAP;
    const fitsLeft = screenX >= TOOLBAR_WIDTH + TOOLBAR_GAP;
    return visible && !fitsRight && !fitsLeft;
  });

  const handleBeginEdit = useCallback(
    (noteId: string, options?: BeginEditOptions) => {
      if (editingNoteId === noteId) return;
      setResizingNoteId(null);
      setEditingNoteId(noteId);
      if (activeNoteId !== noteId) onActivate(noteId);
      const note = notes.find((item) => item.id === noteId);
      if (note?.browserCapture || note?.hasUnseenUpdate) {
        // Opening the note consumes both the "New" and "Updated" badges.
        void Promise.resolve(
          onUpdateNote(noteId, {
            browserCapture: false,
            hasUnseenUpdate: false,
          }),
        ).catch(() => undefined);
      }
      clearEditZoomTimer();
      if (options?.zoom) {
        editZoomTimerRef.current = window.setTimeout(() => {
          editZoomTimerRef.current = null;
          focusNote(noteId, options.anchor);
        }, 100);
      }
    },
    [
      activeNoteId,
      clearEditZoomTimer,
      editingNoteId,
      focusNote,
      notes,
      onActivate,
      onUpdateNote,
    ],
  );

  const handleBeginResize = useCallback(
    (noteId: string) => {
      clearEditZoomTimer();
      setEditingNoteId(null);
      setResizingNoteId(noteId);
      if (activeNoteId !== noteId) onActivate(noteId);
    },
    [activeNoteId, clearEditZoomTimer, onActivate],
  );

  const handleEndResize = useCallback((noteId: string) => {
    // Leaving the note in the resizing state keeps the frozen dimensions and
    // clipped overflow from the drag, so text stays cropped after release.
    setResizingNoteId((current) => (current === noteId ? null : current));
  }, []);

  const handleEditorReady = useCallback((noteId: string, editor: Editor | null) => {
    if (!editor) {
      editorsRef.current.delete(noteId);
      return;
    }
    editorsRef.current.set(noteId, editor);
  }, []);

  const registerLiveContent = useCallback(
    (noteId: string, getter: (() => NoteContentSnapshot) | null) => {
      if (getter) liveContentRef.current.set(noteId, getter);
      else liveContentRef.current.delete(noteId);
    },
    [],
  );

  const getLiveContent = useCallback((noteId: string): NoteContentSnapshot | null => {
    return liveContentRef.current.get(noteId)?.() ?? null;
  }, []);

  const handleDownloadSelected = useCallback(async (format: NoteDownloadFormat) => {
    if (batchExporting || selectedNotes.length < 2) return;
    setBatchExporting(true);
    try {
      const downloads = buildSelectionDownloads(
        selectedNotes,
        getLiveContent,
        format,
      );
      const result = await requestBatchExport(
        downloads.map((download) => ({
          filename: download.filename,
          text: download.text,
        })),
        canvas.name,
      );
      if (result.mode === 'tab') {
        notify({
          kind: 'info',
          message: 'Choose a destination folder in the new tab to save the selected elements.',
        });
        return;
      }
      const saved = result.result.saved.length;
      const failed = result.result.failed.length;
      notify({
        kind: failed > 0 ? 'warning' : 'success',
        message:
          failed > 0
            ? `Saved ${saved} files; ${failed} could not be written.`
            : `Saved ${saved} files to “${result.result.directoryName}”.`,
      });
    } catch (error) {
      if (isBatchExportAbort(error)) return;
      notify({
        kind: 'error',
        message: batchExportErrorMessage(error),
      });
    } finally {
      setBatchExporting(false);
    }
  }, [
    batchExporting,
    canvas.name,
    getLiveContent,
    notify,
    selectedNotes,
  ]);

  const handleNoteLayoutChange = useCallback(
    (noteId: string, layout: NoteLayout) => {
      // Keep the final resize/drag geometry visible while the IndexedDB write
      // is in flight. Without this, clearing the active resize state can briefly
      // re-apply the older persisted layout and make a text card shrink.
      pendingLayoutsRef.current.set(noteId, layout);
      // A layout write can finish after its note was deleted (an empty note is
      // discarded on blur), so never let that rejection escape.
      void Promise.resolve(onNoteLayoutChange(noteId, layout)).catch(() => {
        // The note no longer exists; nothing to persist.
      });
    },
    [onNoteLayoutChange],
  );

  const callbacksRef = useRef({
    onUpdateNote,
    onNoteSaveStatusChange,
    onInsertionApplied,
    onNoteAction,
    onActivate,
    onInsertSelection,
    onZoomNote: handleZoomNote,
    onBeginEdit: handleBeginEdit,
    onBeginResize: handleBeginResize,
    onEndResize: handleEndResize,
    onEditorReady: handleEditorReady,
    onDiscardEmptyNote,
    onNoteLayoutChange: handleNoteLayoutChange,
    getLiveContent,
    onRegisterLiveContent: registerLiveContent,
  });
  callbacksRef.current = {
    onUpdateNote,
    onNoteSaveStatusChange,
    onInsertionApplied,
    onNoteAction,
    onActivate,
    onInsertSelection,
    onZoomNote: handleZoomNote,
    onBeginEdit: handleBeginEdit,
    onBeginResize: handleBeginResize,
    onEndResize: handleEndResize,
    onEditorReady: handleEditorReady,
    onDiscardEmptyNote,
    onNoteLayoutChange: handleNoteLayoutChange,
    getLiveContent,
    onRegisterLiveContent: registerLiveContent,
  };

  useEffect(() => {
    if (lastCanvasIdRef.current === canvas.id) return;
    lastCanvasIdRef.current = canvas.id;
    pendingLayoutsRef.current.clear();
    focusZoomRef.current = null;
    setSingleClickFocus(null);
    horizontalSnapGestureRef.current = false;
    snapLockRef.current = { x: null, y: null };
    setSnapGuides((current) => (current.length === 0 ? current : []));
    setEditingNoteId(null);
    setResizingNoteId(null);
    setHoveredNoteId(null);
    setTitlePanelEditing(false);
    setSelectionInProgress(false);
    clearNodeSelection();
    titlePanelEditingRef.current = false;
    titlePanelHoveredRef.current = false;
    clearEditZoomTimer();
    clearHoverHideTimer();
    void setViewport(canvas.viewport ?? { x: 0, y: 0, zoom: 1 });
    // The saved viewport is intentionally read only when the canvas changes.
    // Saving a pan or zoom updates canvas.viewport without resetting the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canvas.id,
    clearEditZoomTimer,
    clearHoverHideTimer,
    clearNodeSelection,
    setViewport,
  ]);

  useEffect(() => {
    if (
      hoveredNoteId &&
      (hoveredNoteId === activeNoteId || hoveredNoteId === editingNoteId)
    ) {
      setHoveredNoteId(null);
      setTitlePanelEditing(false);
      titlePanelEditingRef.current = false;
      titlePanelHoveredRef.current = false;
    }
  }, [activeNoteId, editingNoteId, hoveredNoteId]);

  useEffect(() => {
    if (!hoveredNoteId) return;
    if (notes.some((note) => note.id === hoveredNoteId)) return;
    setHoveredNoteId(null);
    setTitlePanelEditing(false);
    titlePanelEditingRef.current = false;
    titlePanelHoveredRef.current = false;
  }, [hoveredNoteId, notes]);

  useEffect(() => {
    if (canvasZoom > TITLE_PANEL_MAX_ZOOM && !titlePanelEditingRef.current) {
      setHoveredNoteId(null);
    }
  }, [canvasZoom]);

  useEffect(() => {
    if (titlePanelVisible) return;
    // The panel can unmount while the pointer is still over it (zoom change,
    // note deleted, canvas switch). Browsers do not dispatch pointerleave for
    // an unmounted element, so clear the stale hover/editing guards here.
    titlePanelHoveredRef.current = false;
    titlePanelEditingRef.current = false;
    setTitlePanelEditing(false);
  }, [titlePanelVisible]);

  useEffect(() => () => clearHoverHideTimer(), [clearHoverHideTimer]);

  useEffect(() => {
    setNodes((current) => {
      const existing = new Map(current.map((node) => [node.id, node]));
      return notes.map((note, index) => {
        const pendingLayout = pendingLayoutsRef.current.get(note.id);
        if (pendingLayout && note.layout && sameLayout(note.layout, pendingLayout)) {
          pendingLayoutsRef.current.delete(note.id);
        }
        const displayedNote = pendingLayout ? { ...note, layout: pendingLayout } : note;
        const layout =
          displayedNote.layout ?? defaultNoteLayout(index, settings.defaultNoteWidth);
        const previous = existing.get(note.id);
        const moving = Boolean(previous?.dragging || previous?.resizing);
        const editing = note.id === editingNoteId;
        const callbacks = callbacksRef.current;
        const data: NoteNodeData = {
          note: displayedNote,
          fontSize: settings.editorFontSize,
          leftPadding: settings.editorLeftPadding,
          autosaveDelayMs: Math.round(settings.autosaveDelaySeconds * 1000),
          defaultNoteWidth: settings.defaultNoteWidth,
          active: note.id === activeNoteId,
          editing,
          resizing: note.id === resizingNoteId,
          discardWhenEmpty: discardEmptyNoteIds.has(note.id),
          insertion,
          onUpdateNote: callbacks.onUpdateNote,
          onNoteSaveStatusChange: callbacks.onNoteSaveStatusChange,
          onInsertionApplied: callbacks.onInsertionApplied,
          onNoteAction: callbacks.onNoteAction,
          onActivate: callbacks.onActivate,
          onBeginEdit: callbacks.onBeginEdit,
          onBeginResize: callbacks.onBeginResize,
          onEndResize: callbacks.onEndResize,
          onEditorReady: callbacks.onEditorReady,
          onDiscardEmpty: callbacks.onDiscardEmptyNote,
          onInsertSelection: callbacks.onInsertSelection,
          onZoomNote: callbacks.onZoomNote,
          onLayoutChange: callbacks.onNoteLayoutChange,
          getLiveContent: callbacks.getLiveContent,
          onRegisterLiveContent: callbacks.onRegisterLiveContent,
          singleClickFocusZoom:
            singleClickFocus?.noteId === note.id ? singleClickFocus.zoom : null,
        };
        const imageNote = note.kind === 'image';
        const resizing = note.id === resizingNoteId;
        const widthLocked = noteWidthIsLocked(layout);
        const effectiveWidth = widthLocked ? layout.width : settings.defaultNoteWidth;
        const imageAspectRatio =
          layout.width > 0 && layout.height > 0 ? layout.width / layout.height : 1;
        const effectiveImageHeight = Math.max(
          80,
          Math.round(effectiveWidth / Math.max(imageAspectRatio, 0.01)),
        );
        const measuredWidth = previous?.measured?.width ?? previous?.width;
        const measuredHeight = previous?.measured?.height ?? previous?.height;
        let style: { width?: number; height?: number };
        if (moving && previous) {
          style = {
            width: previous.style?.width as number | undefined,
            height: previous.style?.height as number | undefined,
          };
        } else if (resizing) {
          // Freeze the element at its rendered size so entering resize mode
          // never shrinks a note whose editor grew beyond the stored layout.
          style = {
            width: measuredWidth ?? effectiveWidth,
            height: measuredHeight ?? (imageNote ? effectiveImageHeight : layout.height),
          };
        } else if (imageNote) {
          style = { width: effectiveWidth, height: effectiveImageHeight };
        } else {
          // Text notes are width-only: their height always follows the content,
          // so nothing is ever cropped and the editor never scrolls internally.
          // A legacy `heightLocked` value is intentionally ignored.
          style = { width: effectiveWidth };
        }
        const dimensions =
          imageNote || resizing
            ? { width: style.width, height: style.height }
            : { width: undefined, height: undefined };
        // While an editor is active, note updates and caret-follow layout
        // writes must not rebuild its React Flow node. The TipTap document is
        // the source of truth, and updating the node during typing can reset
        // the focused selection. The latest note is applied when editing ends.
        const keepEditingNode =
          editing &&
          previous?.data.editing &&
          !moving &&
          previous.data.active === data.active &&
          previous.data.resizing === data.resizing &&
          previous.data.discardWhenEmpty === data.discardWhenEmpty &&
          previous.data.insertion === data.insertion &&
          previous.data.fontSize === data.fontSize &&
          previous.data.leftPadding === data.leftPadding &&
          previous.data.defaultNoteWidth === data.defaultNoteWidth &&
          previous.data.singleClickFocusZoom === data.singleClickFocusZoom &&
          previous.style?.width === style.width &&
          previous.style?.height === style.height;
        if (keepEditingNode) return previous;
        return {
          ...previous,
          ...dimensions,
          id: note.id,
          type: 'note',
          position:
            (moving || editing) && previous
              ? previous.position
              : { x: layout.x, y: layout.y },
          style,
          zIndex: note.id === activeNoteId ? 1000 : layout.zIndex,
          data,
        };
      });
    });
  }, [
    activeNoteId,
    discardEmptyNoteIds,
    editingNoteId,
    resizingNoteId,
    insertion,
    notes,
    setNodes,
    singleClickFocus,
    settings.autosaveDelaySeconds,
    settings.defaultNoteWidth,
    settings.editorFontSize,
    settings.editorLeftPadding,
  ]);

  useEffect(() => {
    if (searchOpen) return;
    searchFocusRequestRef.current += 1;
    searchViewportMoveAtRef.current = 0;
    setSearchQuery('');
    setSearchMatches([]);
    setActiveSearchIndex(0);
    clearCanvasSearchHighlights();
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    clearEditZoomTimer();
    setEditingNoteId(null);
    setResizingNoteId(null);
    setSelectionInProgress(false);
    clearNodeSelection();
  }, [clearEditZoomTimer, clearNodeSelection, searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) {
      lastSearchQueryRef.current = '';
      return;
    }
    const query = searchQuery.trim();
    const queryChanged = lastSearchQueryRef.current !== query;
    lastSearchQueryRef.current = query;
    if (!query) {
      setSearchMatches([]);
      setActiveSearchIndex(0);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      const container = canvasRef.current;
      if (!container || cancelled) return;
      const matches = collectCanvasSearchMatches(container, query);
      if (cancelled) return;
      setSearchMatches(matches);
      // A viewport move or autosave can recreate the rendered DOM and make us
      // rescan. Keep the reader on the same match unless the query changed.
      setActiveSearchIndex((current) => {
        if (queryChanged || matches.length === 0) return 0;
        return Math.min(current, matches.length - 1);
      });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [editingNoteId, searchOpen, searchQuery, searchSourceKey]);

  useEffect(() => {
    if (!searchOpen || searchMatches.length === 0) {
      clearCanvasSearchHighlights();
      return;
    }
    applyCanvasSearchHighlights(searchMatches, activeSearchIndex);
    return () => clearCanvasSearchHighlights();
  }, [activeSearchIndex, searchMatches, searchOpen]);

  useEffect(() => {
    if (!searchOpen || searchMatches.length === 0) return;
    const index = Math.min(activeSearchIndex, searchMatches.length - 1);
    const match = searchMatches[index];
    if (match) focusSearchMatchRef.current(match);
  }, [activeSearchIndex, searchMatches, searchOpen]);

  useEffect(() => {
    if (!selectionInProgress) return;
    // Releasing Ctrl mid-drag can make React Flow skip `onSelectionEnd`.
    // Listening for the pointer release at the window level guarantees the
    // batch bar is revealed as soon as the gesture is actually over.
    const finish = () => setSelectionInProgress(false);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    return () => {
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
    };
  }, [selectionInProgress]);

  const closeCanvasSearch = useCallback(() => {
    const searchMovedViewport = searchViewportMoveAtRef.current > 0;
    searchViewportMoveAtRef.current = 0;
    searchFocusRequestRef.current += 1;
    clearCanvasSearchHighlights();
    setSearchQuery('');
    setSearchMatches([]);
    setActiveSearchIndex(0);
    onSearchClose();
    // Persist the final search position once, instead of after every keystroke.
    if (searchMovedViewport) onViewportChange(canvas.id, getViewport());
  }, [canvas.id, getViewport, onSearchClose, onViewportChange]);

  const navigateSearch = useCallback(
    (direction: number) => {
      setActiveSearchIndex((current) => {
        if (searchMatches.length === 0) return 0;
        return (current + direction + searchMatches.length) % searchMatches.length;
      });
    },
    [searchMatches.length],
  );

  useEffect(() => {
    if (editingNoteId && activeNoteId !== editingNoteId) setEditingNoteId(null);
    if (resizingNoteId && activeNoteId !== resizingNoteId) setResizingNoteId(null);
  }, [activeNoteId, editingNoteId, resizingNoteId]);

  useEffect(() => () => clearEditZoomTimer(), [clearEditZoomTimer]);

  useEffect(() => {
    if (!editRequest) return;
    if (handledEditRequestRef.current === editRequest.nonce) return;
    if (!notes.some((note) => note.id === editRequest.noteId)) return;
    handledEditRequestRef.current = editRequest.nonce;
    handleBeginEdit(
      editRequest.noteId,
      editRequest.zoom
        ? { zoom: true, anchor: editRequest.anchor }
        : undefined,
    );
  }, [editRequest, handleBeginEdit, notes]);

  useEffect(() => {
    if (!revealRequest) return;
    const timer = window.setTimeout(() => {
      const node = getNode(revealRequest.noteId);
      if (!node) return;
      const width = Number(
        node.measured?.width ?? node.width ?? node.style?.width ?? 430,
      );
      const height = Number(
        node.measured?.height ?? node.height ?? node.style?.height ?? 340,
      );
      const centerX = node.position.x + (Number.isFinite(width) ? width : 430) / 2;
      const focusY =
        revealRequest.verticalAnchor === 'top'
          ? node.position.y
          : node.position.y + (Number.isFinite(height) ? height : 340) / 2;
      const zoom = Math.max(0.55, Math.min(1, getZoom()));
      if (
        !Number.isFinite(centerX) ||
        !Number.isFinite(focusY) ||
        !Number.isFinite(zoom)
      ) {
        return;
      }
      void setCenter(centerX, focusY, {
        zoom,
        duration: 360,
      });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [getNode, getZoom, revealRequest, setCenter]);

  const markViewportInteraction = useCallback(() => {
    viewportInteractedAtRef.current = performance.now();
  }, []);

  const getCanvasRect = useCallback(
    () => canvasRef.current?.getBoundingClientRect() ?? null,
    [],
  );

  const handleSelectionScrollStart = useCallback(() => {
    selectionScrollActiveRef.current = true;
  }, []);

  const handleSelectionScrollEnd = useCallback(() => {
    selectionScrollActiveRef.current = false;
    markViewportInteraction();
    // Persist the final viewport once: the per-frame pans above are transient.
    onViewportChange(canvas.id, getViewport());
  }, [canvas.id, getViewport, markViewportInteraction, onViewportChange]);

  const { begin: beginSelectionAutoScroll } = useSelectionAutoScroll({
    getViewport,
    setViewport,
    getCanvasRect,
    onScrollStart: handleSelectionScrollStart,
    onScrollEnd: handleSelectionScrollEnd,
  });

  /**
   * Viewport X that centers the note focused by a single click. Sticky
   * centering is available only at the exact zoom that click established.
   */
  const focusCenterX = useCallback(
    (viewport: Viewport): number | null => {
      if (canvasWidth <= 0) return null;
      const focus = focusZoomRef.current;
      if (!focus || focus.noteId !== activeNoteId) return null;
      if (Math.abs(viewport.zoom - focus.zoom) > 0.001) return null;
      const node = getNode(focus.noteId);
      if (!node) return null;
      const width = Math.max(
        1,
        Number(
          node.measured?.width ??
            node.width ??
            node.style?.width ??
            settings.defaultNoteWidth,
        ),
      );
      const noteCenterX = node.position.x + width / 2;
      const centeredX = canvasWidth / 2 - noteCenterX * viewport.zoom;
      return Number.isFinite(centeredX) ? centeredX : null;
    },
    [activeNoteId, canvasWidth, getNode, settings.defaultNoteWidth],
  );

  const handleMoveStart: OnMoveStart = useCallback(
    (event) => {
      // A programmatic viewport change (focus animation, a snap correction, or
      // restoring a canvas) is not a new user gesture, so it must not re-arm
      // the sticky zone and trap the pan.
      if (event) {
        horizontalSnapGestureRef.current = false;
        // A pan or pinch moves the note under the pointer, so the captured
        // edge geometry is stale; dismiss until the pointer finds an edge again.
        hideEdgeToolbar();
      }
      markViewportInteraction();
    },
    [hideEdgeToolbar, markViewportInteraction],
  );

  const handleMove: OnMove = useCallback(
    (event, viewport) => {
      // Only real pan/zoom gestures snap. Programmatic viewport updates must
      // never be pulled toward the center.
      if (!event) return;
      const centeredX = focusCenterX(viewport);
      if (centeredX === null) return;
      const offset = viewport.x - centeredX;
      if (Math.abs(offset) > HORIZONTAL_SNAP_DISTANCE) {
        // Leaving the sticky zone deliberately re-arms it, so a later move back
        // toward the centered position can stick again in the same gesture.
        horizontalSnapGestureRef.current = false;
        return;
      }
      if (horizontalSnapGestureRef.current) return;
      if (Math.abs(offset) <= 0.5) return;
      // Snap once each time the note enters the zone, then let the movement
      // continue freely. A deliberate horizontal pan can therefore leave it.
      horizontalSnapGestureRef.current = true;
      void setViewport({ x: centeredX, y: viewport.y, zoom: viewport.zoom });
    },
    [focusCenterX, setViewport],
  );

  const handleMoveEnd: OnMoveEnd = useCallback(
    (_event, viewport) => {
      markViewportInteraction();
      // Auto-scrolling a selection pans the canvas every frame. Only the final
      // viewport is saved, when the drag ends.
      if (selectionScrollActiveRef.current) return;
      // Search results move the viewport locally to reveal each match. Saving
      // those transient moves would recreate canvas state on every keystroke.
      if (performance.now() - searchViewportMoveAtRef.current < 1000) return;
      // Wheel pans report the viewport from before any live correction, so
      // settle from the store value and snap it when it is still near center.
      const current = getViewport();
      const centeredX = focusCenterX(current);
      if (
        centeredX !== null &&
        Math.abs(current.x - centeredX) <= HORIZONTAL_SNAP_DISTANCE
      ) {
        const snapped = { ...current, x: centeredX };
        if (Math.abs(current.x - centeredX) > 0.5) void setViewport(snapped);
        onViewportChange(canvas.id, snapped);
        return;
      }
      onViewportChange(canvas.id, viewport);
    },
    [
      canvas.id,
      focusCenterX,
      getViewport,
      markViewportInteraction,
      onViewportChange,
      setViewport,
    ],
  );

  /**
   * Resolves the magnetic alignment for a node using its raw (unsnapped)
   * position. `getNodes()` is the live React Flow store, so the other elements'
   * current positions and measured sizes are used even mid-drag.
   */
  const resolveDragSnap = useCallback(
    (node: NoteCanvasNode) => {
      const fallback = {
        dx: 0,
        dy: 0,
        guides: [] as AlignmentGuide[],
        lockX: null as AxisLock | null,
        lockY: null as AxisLock | null,
        position: node.position,
      };

      const liveNodes = getNodes();
      // A group drag moves every selected element together; snapping just the
      // grabbed one would pull it out of formation, so leave group drags free.
      if (liveNodes.some((other) => other.id !== node.id && other.selected)) {
        return fallback;
      }

      const layout = node.data.note.layout;
      const width = Math.max(
        1,
        Number(
          node.measured?.width ??
            node.width ??
            layout?.width ??
            settings.defaultNoteWidth,
        ),
      );
      const height = Math.max(
        1,
        Number(node.measured?.height ?? node.height ?? layout?.height ?? 340),
      );
      const others = liveNodes
        .filter((other) => other.id !== node.id)
        .map((other) => {
          const otherLayout = other.data.note.layout;
          return {
            x: other.position.x,
            y: other.position.y,
            width: Number(
              other.measured?.width ??
                other.width ??
                otherLayout?.width ??
                settings.defaultNoteWidth,
            ),
            height: Number(
              other.measured?.height ?? other.height ?? otherLayout?.height ?? 340,
            ),
          };
        });
      const zoom = Math.max(CANVAS_MIN_ZOOM, getZoom());
      const result = findAlignmentSnap(
        { x: node.position.x, y: node.position.y, width, height },
        others,
        {
          // Thresholds are screen pixels, so convert them into flow units.
          snapDistance: SNAP_ACTIVATE_DISTANCE_PX / zoom,
          releaseDistance: SNAP_RELEASE_DISTANCE_PX / zoom,
          lockX: snapLockRef.current.x,
          lockY: snapLockRef.current.y,
        },
      );
      return {
        ...result,
        position: {
          x: node.position.x + result.dx,
          y: node.position.y + result.dy,
        },
      };
    },
    [getNodes, getZoom, settings.defaultNoteWidth],
  );

  const handleNodeDrag: OnNodeDrag<NoteCanvasNode> = useCallback(
    (_event, node) => {
      const resolved = resolveDragSnap(node);
      snapLockRef.current = { x: resolved.lockX, y: resolved.lockY };
      setSnapGuides((current) =>
        sameGuides(current, resolved.guides) ? current : resolved.guides,
      );
      if (resolved.dx !== 0 || resolved.dy !== 0) {
        setNodes((current) =>
          current.map((item) =>
            item.id === node.id ? { ...item, position: resolved.position } : item,
          ),
        );
      }
    },
    [resolveDragSnap, setNodes],
  );

  const handleNodeSelectionClick = useCallback(
    (event: ReactMouseEvent) => {
      // React Flow may have just selected the clicked node. Plain canvas
      // navigation must not leave a stray single-node selection behind.
      if (!event.ctrlKey && !event.metaKey) clearNodeSelection();
    },
    [clearNodeSelection],
  );

  const handleDragStop: OnNodeDrag<NoteCanvasNode> = useCallback(
    (event, node) => {
      if (!event.ctrlKey && !event.metaKey) clearNodeSelection();
      // React Flow reports the raw pointer position when the drag ends, so the
      // snap is resolved once more to persist the alignment the user saw.
      const resolved = resolveDragSnap(node);
      snapLockRef.current = { x: null, y: null };
      setSnapGuides((current) => (current.length === 0 ? current : []));
      if (resolved.dx !== 0 || resolved.dy !== 0) {
        setNodes((current) =>
          current.map((item) =>
            item.id === node.id ? { ...item, position: resolved.position } : item,
          ),
        );
      }
      const draggedNote = notes.find((item) => item.id === node.id);
      // A resize may have just completed and still be in flight; prefer the
      // newest geometry over the stale `notes` prop so moving an element never
      // resets its manually chosen size. Only position and stacking change.
      const storedLayout =
        pendingLayoutsRef.current.get(node.id) ??
        node.data.note.layout ??
        draggedNote?.layout;
      const style = node.style ?? {};
      const widthLocked = storedLayout ? noteWidthIsLocked(storedLayout) : false;
      const width = widthLocked
        ? (storedLayout?.width ?? Number(style.width ?? node.width ?? settings.defaultNoteWidth))
        : Number(
            node.measured?.width ??
              style.width ??
              node.width ??
              storedLayout?.width ??
              settings.defaultNoteWidth,
          );
      const height =
        storedLayout?.height ??
        Number(style.height ?? node.height ?? node.measured?.height ?? 340);
      const topZ = notes.reduce(
        (highest, note) => Math.max(highest, note.layout?.zIndex ?? 0),
        0,
      );
      handleNoteLayoutChange(node.id, {
        x: resolved.position.x,
        y: resolved.position.y,
        width,
        height,
        zIndex: Math.max(topZ + 1, storedLayout?.zIndex ?? 0),
        heightLocked: storedLayout?.heightLocked,
        widthLocked: storedLayout ? storedLayout.widthLocked : undefined,
      });
    },
    [
      clearNodeSelection,
      handleNoteLayoutChange,
      notes,
      resolveDragSnap,
      setNodes,
      settings.defaultNoteWidth,
    ],
  );

  const addCanvasImages = useCallback(
    (files: File[], clientX: number, clientY: number) => {
      const images = files.filter((file) => file.type.startsWith('image/'));
      images.forEach((file, index) => {
        const position = screenToFlowPosition({
          x: clientX + index * 28,
          y: clientY + index * 28,
        });
        onCanvasImage(file, position);
      });
    },
    [onCanvasImage, screenToFlowPosition],
  );

  useEffect(() => {
    // Clipboard events do not carry pointer coordinates. Track the real cursor
    // at the window level so a paste that follows a keyboard focus change still
    // lands where the pointer actually is over the canvas.
    const updatePointer = (event: PointerEvent) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      pointerRef.current = { x: event.clientX, y: event.clientY, inside };
    };
    window.addEventListener('pointermove', updatePointer, { passive: true });
    window.addEventListener('pointerdown', updatePointer, { passive: true });
    return () => {
      window.removeEventListener('pointermove', updatePointer);
      window.removeEventListener('pointerdown', updatePointer);
    };
  }, []);

  useEffect(() => {
    const canvasElement = canvasRef.current;
    if (!canvasElement) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = canvasElement.getBoundingClientRect();
      const viewport = getViewport();
      const delta =
        event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
      // Chrome delivers touchpad pinch gestures as ctrl+wheel events. Scaling
      // the exponent changes only the response inside this canvas; the browser
      // and every other page keep their own gesture handling.
      const sensitivity = Math.min(
        TOUCHPAD_ZOOM_SENSITIVITY_MAX,
        Math.max(
          TOUCHPAD_ZOOM_SENSITIVITY_MIN,
          settings.touchpadZoomSensitivity || TOUCHPAD_ZOOM_SENSITIVITY_DEFAULT,
        ),
      );
      const factor = Math.exp(-delta * 0.0018 * sensitivity);
      const zoom = Math.min(
        CANVAS_MAX_ZOOM,
        Math.max(CANVAS_MIN_ZOOM, viewport.zoom * factor),
      );
      if (zoom === viewport.zoom) return;
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const flowX = (x - viewport.x) / viewport.zoom;
      const flowY = (y - viewport.y) / viewport.zoom;
      void setViewport({
        x: x - flowX * zoom,
        y: y - flowY * zoom,
        zoom,
      });
    };
    canvasElement.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    return () => canvasElement.removeEventListener('wheel', handleWheel, { capture: true });
  }, [getViewport, setViewport, settings.touchpadZoomSensitivity]);

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          '.note-card, .canvas-note-title-panel, .note-anchored-toolbar, input, textarea, select, [contenteditable="true"]',
        )
      ) {
        return;
      }

      const rect = canvasRef.current?.getBoundingClientRect();
      const pasteX = pointerRef.current.inside
        ? pointerRef.current.x
        : rect
          ? rect.left + rect.width / 2
          : window.innerWidth / 2;
      const pasteY = pointerRef.current.inside
        ? pointerRef.current.y
        : rect
          ? rect.top + rect.height / 2
          : window.innerHeight / 2;

      const files = event.clipboardData?.files;
      const images = files
        ? [...files].filter((file) => file.type.startsWith('image/'))
        : [];
      if (images.length > 0) {
        event.preventDefault();
        addCanvasImages(images, pasteX, pasteY);
        return;
      }

      const text = event.clipboardData?.getData('text/plain') ?? '';
      const html = event.clipboardData?.getData('text/html') ?? '';
      if (!text.trim() && !html.trim()) return;
      event.preventDefault();
      onCanvasText(
        text,
        screenToFlowPosition({ x: pasteX, y: pasteY }),
        html || undefined,
      );
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [addCanvasImages, onCanvasText, screenToFlowPosition]);

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest('.note-card, .canvas-note-title-panel'))
      return;
    if ([...event.dataTransfer.items].some((item) => item.kind === 'file')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest('.note-card, .canvas-note-title-panel'))
      return;
    const images = [...event.dataTransfer.files].filter((file) =>
      file.type.startsWith('image/'),
    );
    if (!images.length) return;
    event.preventDefault();
    event.stopPropagation();
    addCanvasImages(images, event.clientX, event.clientY);
  };

  const leaveEditorSession = useCallback(() => {
    clearEditZoomTimer();
    setEditingNoteId(null);
    setResizingNoteId(null);
    // Drop the editor's stale highlight as well, so the deselected element no
    // longer looks focused.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) selection.removeAllRanges();
    onDeselectNote();
  }, [clearEditZoomTimer, onDeselectNote]);

  const handlePaneClick = useCallback(() => {
    const pressOrigin = pressOriginRef.current;
    pressOriginRef.current = null;
    // Selecting text inside a note and releasing the pointer over the empty
    // pane dispatches a click on the pane. That is still part of the text
    // selection gesture, not a request to deselect the element. The press
    // origin, not the current DOM selection, is what identifies that gesture:
    // an old non-collapsed editor selection survives a click on the pane (the
    // pane is not selectable), and treating it as an active selection used to
    // stop physical mouse clicks from ever leaving the editor.
    if (pressOrigin?.insideNote) return;
    // Precision touchpads can finish a pan with a stray click. The viewport
    // just moved, so that click belongs to the navigation gesture, not to an
    // intentional request to leave the editor.
    if (performance.now() - viewportInteractedAtRef.current < 180) return;

    clearNodeSelection();
    leaveEditorSession();
  }, [clearNodeSelection, leaveEditorSession]);

  const handleCanvasPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const target = event.target;

      if (event.button === 0 && target instanceof Element) {
        const selectionModifier = event.ctrlKey || event.metaKey;
        const insideEditingNote = Boolean(target.closest('.note-card.is-editing'));
        const onCanvasSurface =
          Boolean(target.closest('.react-flow__pane')) &&
          !target.closest(
            '.react-flow__panel, .note-anchored-toolbar, .canvas-search, button, input, textarea, select, a, [role="menu"]',
          );

        if (!selectionModifier) {
          // A plain press on a node or the empty pane leaves multi-selection
          // immediately. Doing this on the press (rather than waiting for a
          // pane click) also works when slight mouse drift turns the gesture
          // into a pan or a node drag.
          if (target.closest('.react-flow__node-note') || onCanvasSurface) {
            clearNodeSelection();
          }
        } else if (onCanvasSurface && !insideEditingNote) {
          // Ctrl is a separate selection mode. Leaving the editor now prevents
          // the single-note toolbar from competing with the batch action bar.
          if (activeNoteId || editingNoteId !== null || resizingNoteId !== null) {
            leaveEditorSession();
          }
        }
      }

      // Pan the canvas when a text-selection drag reaches a vertical edge, so a
      // note longer than the viewport can be selected without releasing the
      // mouse button. Shift-clicks and multi-clicks have their own selection
      // semantics and are left untouched.
      if (
        event.button === 0 &&
        event.pointerType === 'mouse' &&
        !event.shiftKey &&
        event.detail <= 1 &&
        target instanceof Element
      ) {
        const content = target.closest('.ProseMirror');
        // Dragging an image or another draggable node is not a text selection.
        const draggable = target.closest('.ProseMirror img, .ProseMirror [draggable="true"]');
        const noteId = content?.closest('.react-flow__node')?.getAttribute('data-id');
        const editor = noteId ? editorsRef.current.get(noteId) : null;
        if (
          content &&
          !draggable &&
          editor &&
          !editor.isDestroyed &&
          editor.isEditable
        ) {
          beginSelectionAutoScroll(editor, { x: event.clientX, y: event.clientY });
        }
      }

      const insideNote =
        target instanceof Element &&
        Boolean(
          target.closest(
            '.note-card, .note-anchored-toolbar, .note-resize-handle, .note-edge-resize, [contenteditable="true"]',
          ),
        );
      pressOriginRef.current = insideNote ? { insideNote: true } : null;

      // React Flow only reports a pane click when the pointer stays within a
      // pixel while the button is down; a physical mouse drifts more than that,
      // d3-zoom treats the press as a pan, and d3-drag swallows the click. So
      // deselect on the press itself instead of waiting for the pane click.
      if (event.button !== 0 || insideNote) return;
      if (!(target instanceof Element) || !target.closest('.react-flow__pane')) return;
      // Panels and form controls inside the viewport are not the empty pane.
      if (
        target.closest(
          '.react-flow__panel, .react-flow__node, button, input, textarea, select, a, [role="menu"], [contenteditable="true"]',
        )
      )
        return;
      // Precision touchpads can finish a pan with a stray click; leave that
      // click to the navigation gesture.
      if (performance.now() - viewportInteractedAtRef.current < 180) return;
      if (!activeNoteId && editingNoteId === null && resizingNoteId === null) return;

      leaveEditorSession();
    },
    [
      activeNoteId,
      beginSelectionAutoScroll,
      clearNodeSelection,
      editingNoteId,
      leaveEditorSession,
      resizingNoteId,
    ],
  );

  const handleCanvasDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // Only the empty pane creates a note. Nodes, toolbars, panels, and form
      // controls keep their own double-click behaviour.
      if (!target.closest('.react-flow__pane')) return;
      if (target.closest(CANVAS_DOUBLE_CLICK_IGNORE)) return;

      event.preventDefault();
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      onCanvasEmptyNote(position, {
        anchor: { x: event.clientX, y: event.clientY },
      });
    },
    [onCanvasEmptyNote, screenToFlowPosition],
  );

  const currentSearchIndex =
    searchMatches.length > 0
      ? Math.min(activeSearchIndex, searchMatches.length - 1)
      : 0;

  return (
    <div
      className={classNames(
        'canvas-view',
        multiSelectionActive && 'is-multi-selecting',
      )}
      ref={canvasRef}
      onPointerDownCapture={handleCanvasPointerDownCapture}
      onPointerMoveCapture={handleCanvasPointerMove}
      onPointerLeave={() => {
        pointerRef.current.inside = false;
        scheduleTitlePanelHide();
        scheduleEdgeToolbarHide();
      }}
      onDoubleClick={handleCanvasDoubleClick}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <ReactFlow<NoteCanvasNode>
        nodes={nodes}
        edges={[]}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onPaneClick={handlePaneClick}
        onNodeClick={handleNodeSelectionClick}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleDragStop}
        onMoveStart={handleMoveStart}
        onMove={handleMove}
        onMoveEnd={handleMoveEnd}
        onSelectionStart={() => setSelectionInProgress(true)}
        onSelectionEnd={() => setSelectionInProgress(false)}
        selectionKeyCode={['Control', 'Meta']}
        multiSelectionKeyCode={['Control', 'Meta']}
        selectionMode={SelectionMode.Partial}
        selectionOnDrag={false}
        selectNodesOnDrag={false}
        defaultViewport={canvas.viewport ?? { x: 0, y: 0, zoom: 1 }}
        minZoom={CANVAS_MIN_ZOOM}
        maxZoom={CANVAS_MAX_ZOOM}
        nodesConnectable={false}
        deleteKeyCode={null}
        nodeDragThreshold={4}
        panOnScroll
        panOnScrollSpeed={0.9}
        zoomOnScroll={false}
        zoomOnPinch={false}
        zoomOnDoubleClick={false}
        proOptions={{ hideAttribution: true }}
        fitView={false}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={22}
          size={1.1}
          color="var(--line-faint)"
        />
        {snapGuides.length > 0 ? (
          <ViewportPortal>
            {snapGuides.map((guide) => {
              // Flow units scale with the viewport, so divide by zoom to keep
              // the guide exactly one screen pixel thick at every zoom level.
              const thickness =
                1 / Math.max(CANVAS_MIN_ZOOM, canvasZoom > 0 ? canvasZoom : 1);
              const length = Math.max(1, guide.to - guide.from);
              return (
                <div
                  key={`${guide.axis}-${guide.position}`}
                  className={`canvas-snap-guide is-${guide.axis}`}
                  style={
                    guide.axis === 'x'
                      ? {
                          left: guide.position,
                          top: guide.from,
                          width: thickness,
                          height: length,
                        }
                      : {
                          left: guide.from,
                          top: guide.position,
                          width: length,
                          height: thickness,
                        }
                  }
                />
              );
            })}
          </ViewportPortal>
        ) : null}
        <Panel position="top-right" className="canvas-fit-panel">
          {compactInsertVisible || edgeToolbarEnabled ? (
            <IconButton
              label="Insert selected text"
              size="sm"
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={() => callbacksRef.current.onInsertSelection()}
            >
              <ClipboardCopy size={15} />
            </IconButton>
          ) : null}
          <IconButton
            label="Fit canvas to view"
            size="sm"
            variant="soft"
            onClick={handleFitCanvas}
          >
            <Scan size={15} />
          </IconButton>
        </Panel>
      </ReactFlow>
      {showMultiSelectionToolbar ? (
        <div
          className="canvas-multi-select-toolbar active-note-toolbar"
          role="toolbar"
          aria-label={`${selectedNodeIds.length} selected elements`}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <span
            className="canvas-multi-select-count"
            aria-live="polite"
            title={`${selectedNodeIds.length} selected`}
          >
            {selectedNodeIds.length}
            <span className="sr-only"> selected</span>
          </span>
          <span className="active-note-toolbar-separator" aria-hidden="true" />
          <ActionMenu
            label={
              batchExporting
                ? 'Preparing selected elements'
                : 'Download selected elements'
            }
            size="sm"
            trigger={<Download size={15} />}
            items={[
              {
                label: 'Markdown (.md)',
                icon: FileCode,
                disabled: batchExporting,
                onSelect: () => void handleDownloadSelected('markdown'),
              },
              {
                label: 'Plain text (.txt)',
                icon: FileText,
                disabled: batchExporting,
                onSelect: () => void handleDownloadSelected('text'),
              },
            ]}
          />
          <span className="active-note-toolbar-separator" aria-hidden="true" />
          <IconButton
            label="Delete selected elements"
            variant="danger"
            size="sm"
            onClick={() => onDeleteNotes([...selectedNodeIds])}
          >
            <Trash2 size={15} />
          </IconButton>
        </div>
      ) : null}
      {edgeToolbar && activeNote && activeNote.id === edgeToolbar.noteId ? (
        <div
          ref={edgeToolbarRef}
          className={classNames(
            'note-anchored-toolbar',
            'edge-note-toolbar',
            `is-${edgeToolbar.side}`,
            edgeToolbarClosing && 'is-closing',
          )}
          onPointerEnter={clearEdgeToolbarHide}
          onPointerLeave={(event) => {
            // Moving from the toolbar back toward the note keeps it alive; the
            // pointer move handler cancels this dismissal when it lands in the
            // corridor between the two.
            const anchor = edgeToolbarAnchorRef.current;
            if (
              anchor &&
              edgeToolbarSideRef.current &&
              edgeToolbarRetainsPoint(
                anchor.cardRect,
                edgeToolbarSideRef.current,
                null,
                event.clientX,
                event.clientY,
              )
            ) {
              return;
            }
            scheduleEdgeToolbarHide();
          }}
        >
          <ActiveNoteToolbar
            key={activeNote.id}
            note={activeNote}
            getLiveContent={getLiveContent}
            onNoteAction={onNoteAction}
            onZoomNote={handleEdgeToolbarZoom}
            showInsertSelection={false}
          />
        </div>
      ) : null}
      {titlePanelNote ? (
        <CanvasNoteTitlePanel
          key={titlePanelNote.id}
          note={titlePanelNote}
          onUpdateNote={onUpdateNote}
          onEditingChange={handleTitlePanelEditingChange}
          onPointerEnter={handleTitlePanelPointerEnter}
          onPointerLeave={handleTitlePanelPointerLeave}
        />
      ) : null}
      {searchOpen ? (
        <div className="canvas-search" role="search" aria-label="Find in this canvas">
          <Search size={15} className="canvas-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            placeholder="Find in this canvas"
            aria-label="Find in this canvas"
            spellCheck={false}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeCanvasSearch();
                return;
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                navigateSearch(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="canvas-search-count" aria-live="polite">
            {searchQuery.trim()
              ? `${searchMatches.length > 0 ? currentSearchIndex + 1 : 0} of ${
                  searchMatches.length
                }`
              : ''}
          </span>
          <button
            type="button"
            className="canvas-search-button"
            aria-label="Previous match"
            title="Previous match"
            disabled={searchMatches.length === 0}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => navigateSearch(-1)}
          >
            <ChevronUp size={15} />
          </button>
          <button
            type="button"
            className="canvas-search-button"
            aria-label="Next match"
            title="Next match"
            disabled={searchMatches.length === 0}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => navigateSearch(1)}
          >
            <ChevronDown size={15} />
          </button>
          <button
            type="button"
            className="canvas-search-button canvas-search-close"
            aria-label="Close search"
            title="Close search"
            onClick={closeCanvasSearch}
          >
            <X size={15} />
          </button>
        </div>
      ) : null}
      {notes.length === 0 ? (
        <div className="canvas-empty">
          <div className="canvas-empty-icon">
            <StickyNote size={22} />
          </div>
          <h2>An empty canvas</h2>
          <p>Double-click anywhere to start writing, or paste and drop an image.</p>
          <Button variant="primary" icon={<Plus size={15} />} onClick={onAddNote}>
            Add first note
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function NoteNode({ id, data, width, dragging }: NodeProps<NoteCanvasNode>) {
  const { getNode, getViewport, setViewport } = useReactFlow<NoteCanvasNode>();
  const viewport = useViewport();
  const canvasWidth = useStore((state) => state.width);
  const canvasHeight = useStore((state) => state.height);
  const noteLayout = data.note.layout;
  const dataRef = useRef(data);
  dataRef.current = data;
  const resizeParamsRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const resizeStartRef = useRef<{
    width: number;
    height: number;
    heightLocked: boolean;
    widthLocked: boolean;
  } | null>(null);
  const lastEditingHeightRef = useRef<number | null>(null);
  const lastCaretFollowRef = useRef({ at: 0, shift: 0, viewportY: Number.NaN });
  const nodeX = useStore(
    (state) => state.nodeLookup.get(id)?.internals.positionAbsolute.x ?? noteLayout?.x ?? 0,
  );
  const nodeY = useStore(
    (state) => state.nodeLookup.get(id)?.internals.positionAbsolute.y ?? noteLayout?.y ?? 0,
  );
  const nodeWidth = useStore(
    (state) =>
      state.nodeLookup.get(id)?.measured.width ??
      width ??
      noteLayout?.width ??
      data.defaultNoteWidth,
  );
  const nodeHeight = useStore(
    (state) =>
      state.nodeLookup.get(id)?.measured.height ?? noteLayout?.height ?? 340,
  );

  const screenX = nodeX * viewport.zoom + viewport.x;
  const screenY = nodeY * viewport.zoom + viewport.y;
  const screenWidth = nodeWidth * viewport.zoom;
  const screenHeight = nodeHeight * viewport.zoom;
  const elementRight = screenX + screenWidth;
  const fitsRight = canvasWidth - elementRight >= TOOLBAR_WIDTH + TOOLBAR_GAP;
  const fitsLeft = screenX >= TOOLBAR_WIDTH + TOOLBAR_GAP;
  // Right first, then left. When neither side fits, the full toolbar is hidden
  // and the canvas fit panel renders the single Insert selected text action in
  // the slot the canvas options menu used to occupy.
  const isInside = !fitsRight && !fitsLeft;
  const toolbarPlacement = fitsRight ? 'right' : 'left';
  const toolbarX =
    toolbarPlacement === 'right'
      ? elementRight + TOOLBAR_GAP
      : screenX - TOOLBAR_GAP;
  // The toolbar stays centered on the visible slice of the note.
  const visibleTop = Math.max(0, screenY);
  const visibleBottom = Math.min(canvasHeight, screenY + screenHeight);
  const visibleCenterY =
    visibleBottom > visibleTop
      ? (visibleTop + visibleBottom) / 2
      : screenY + screenHeight / 2;
  const toolbarY = Math.min(
    Math.max(TOOLBAR_HALF_HEIGHT, visibleCenterY),
    Math.max(TOOLBAR_HALF_HEIGHT, canvasHeight - TOOLBAR_HALF_HEIGHT),
  );
  const toolbarTransform = `translate(${toolbarX}px, ${toolbarY}px) translate(${
    toolbarPlacement === 'right' ? 0 : -100
  }%, -50%)`;
  const nodeVisible =
    screenX + screenWidth > 0 &&
    screenX < canvasWidth &&
    screenY + screenHeight > 0 &&
    screenY < canvasHeight;
  // While a note is edited at the zoom its single click established, the
  // always-on toolbar is replaced by the edge-triggered one rendered by the
  // canvas surface. Keeping it hidden here avoids showing both at once.
  const edgeToolbarActive =
    data.active &&
    data.editing &&
    data.singleClickFocusZoom !== null &&
    Math.abs(viewport.zoom - data.singleClickFocusZoom) < 0.001;

  const handleResizeStart = useCallback<OnResizeStart>(
    () => {
      resizeParamsRef.current = null;
      const node = getNode(id);
      const layout = node?.data.note.layout;
      resizeStartRef.current = {
        width: Number(
          node?.measured?.width ?? node?.width ?? node?.style?.width ?? layout?.width ?? 0,
        ),
        height: Number(
          node?.measured?.height ?? node?.height ?? node?.style?.height ?? layout?.height ?? 0,
        ),
        heightLocked: Boolean(layout?.heightLocked),
        widthLocked: Boolean(layout?.widthLocked),
      };
      dataRef.current.onBeginResize(id);
    },
    [getNode, id],
  );

  const handleResize = useCallback<OnResize>((_event, params) => {
    resizeParamsRef.current = {
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
    };
  }, []);

  const persistResize = useCallback(
    (params: { x: number; y: number; width: number; height: number }) => {
      const node = getNode(id);
      if (!node) return;
      const current = node.data.note.layout;
      const isImage = node.data.note.kind === 'image';
      const start = resizeStartRef.current;
      resizeStartRef.current = null;
      // Text notes resize on the horizontal axis only. Their height always
      // follows the reflowed content, so a drag must never freeze it: a locked
      // height would hide everything below the old boundary. Images keep their
      // aspect-based free resize for now.
      const widthChanged = !start || Math.abs(params.width - start.width) > 0.5;
      const heightChanged = !start || Math.abs(params.height - start.height) > 0.5;
      dataRef.current.onLayoutChange(id, {
        x: params.x,
        y: params.y,
        width: params.width,
        height: params.height,
        zIndex: current?.zIndex ?? 1,
        heightLocked: isImage
          ? heightChanged || Boolean(start?.heightLocked)
          : false,
        widthLocked: widthChanged || Boolean(start?.widthLocked),
      });
    },
    [getNode, id],
  );

  const handleResizeEnd = useCallback<OnResizeEnd>(
    (_event, params) => {
      const finalParams = resizeParamsRef.current ?? params;
      resizeParamsRef.current = null;
      persistResize(finalParams);
      dataRef.current.onEndResize(id);
    },
    [id, persistResize],
  );

  /**
   * Pans the viewport just enough to keep the focused caret inside the canvas.
   * Moving the viewport leaves the note DOM untouched, unlike moving the node
   * itself, so ProseMirror keeps both its focus and its selection.
   */
  const followCaret = useCallback((): boolean => {
    const currentData = dataRef.current;
    if (!currentData.editing || currentData.note.kind === 'image') return false;
    const currentViewport = getViewport();
    const shift = caretShiftForNode(id, currentViewport.zoom);
    if (Math.abs(shift) <= 0.5) return false;

    // The height effect and a keyboard event can observe the same caret
    // position before the viewport update is painted, so apply that shift only
    // once. Repeated arrow-key moves are distinguished by the viewport moving.
    const now = performance.now();
    const last = lastCaretFollowRef.current;
    if (
      now - last.at < 48 &&
      Math.abs(last.shift - shift) < 1 &&
      Math.abs(last.viewportY - currentViewport.y) < 0.5
    ) {
      return false;
    }
    lastCaretFollowRef.current = {
      at: now,
      shift,
      viewportY: currentViewport.y,
    };

    void setViewport({
      x: currentViewport.x,
      y: currentViewport.y - shift * currentViewport.zoom,
      zoom: currentViewport.zoom,
    });
    return true;
  }, [getViewport, id, setViewport]);

  useEffect(() => {
    const currentData = dataRef.current;
    if (!currentData.editing || currentData.note.kind === 'image') {
      lastEditingHeightRef.current = null;
      lastCaretFollowRef.current = {
        at: 0,
        shift: 0,
        viewportY: Number.NaN,
      };
      return;
    }
    const node = getNode(id);
    if (!node) return;
    const height = Number(node.measured?.height ?? node.height ?? 0);
    if (!Number.isFinite(height) || height <= 0) return;

    const previousHeight = lastEditingHeightRef.current;
    lastEditingHeightRef.current = height;
    const heightChanged =
      previousHeight !== null && Math.abs(height - previousHeight) > 0.5;
    if (!heightChanged) return;

    followCaret();
  }, [followCaret, getNode, id, nodeHeight]);

  // Caret following is driven by the editor itself (see `onCaretActivity` in
  // NoteCard): ProseMirror reports every edit and selection move, which is the
  // only reliable signal inside the transformed canvas.

  /**
   * The toolbar's zoom button reuses the single-click focus. While the element
   * is being edited the caret is the focal point; otherwise the toolbar's own
   * position is used so the zoom keeps the area the user is looking at.
   */
  const handleZoomNote = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      const caret = dataRef.current.editing ? caretSelectionForNode(id) : null;
      if (caret) {
        dataRef.current.onZoomNote(id, {
          x: caret.rect.left + caret.rect.width / 2,
          y: caret.rect.top + caret.rect.height / 2,
        });
        return;
      }
      const toolbar = event.currentTarget.closest('.active-note-toolbar');
      const toolbarRect =
        toolbar instanceof HTMLElement ? toolbar.getBoundingClientRect() : null;
      if (toolbarRect && toolbarRect.height > 0) {
        dataRef.current.onZoomNote(id, {
          x: toolbarRect.left + toolbarRect.width / 2,
          y: toolbarRect.top + toolbarRect.height / 2,
        });
        return;
      }
      dataRef.current.onZoomNote(id);
    },
    [id],
  );

  return (
    <>
      {data.active && nodeVisible && !isInside && !edgeToolbarActive ? (
        <NodeToolbar
          isVisible
          position={toolbarPlacement === 'left' ? Position.Left : Position.Right}
          align="center"
          offset={8}
          className="note-anchored-toolbar nodrag"
          style={{ transform: toolbarTransform }}
        >
          <ActiveNoteToolbar
            key={data.note.id}
            note={data.note}
            getLiveContent={data.getLiveContent}
            onNoteAction={data.onNoteAction}
            onInsertSelection={data.onInsertSelection}
            onZoomNote={handleZoomNote}
          />
        </NodeToolbar>
      ) : null}
      {data.note.kind === 'image' ? (
        <>
          <NodeResizer
            isVisible={data.active}
            minWidth={280}
            minHeight={80}
            maxWidth={1200}
            maxHeight={1200}
            color="var(--accent)"
            lineClassName="note-edge-resize"
            handleClassName="note-resize-handle"
            onResizeStart={handleResizeStart}
            onResize={handleResize}
            onResizeEnd={handleResizeEnd}
          />
          {data.active
            ? (
                [
                  ['top', 'vertical'],
                  ['bottom', 'vertical'],
                ] as const
              ).map(([position, resizeDirection]) => (
                <NodeResizeControl
                  key={position}
                  position={position}
                  resizeDirection={resizeDirection}
                  className="note-resize-handle note-side-handle"
                  color="var(--accent)"
                  minWidth={280}
                  minHeight={80}
                  maxWidth={1200}
                  maxHeight={1200}
                  onResizeStart={handleResizeStart}
                  onResize={handleResize}
                  onResizeEnd={handleResizeEnd}
                />
              ))
            : null}
        </>
      ) : (
        // Text notes are width-only. A line control spans the complete left and
        // right edge, so a tall note can be resized without scrolling to a tiny
        // handle in the middle. The card reflows after every drag.
        (['left', 'right'] as const).map((position) => (
          <NodeResizeControl
            key={position}
            position={position}
            variant={ResizeControlVariant.Line}
            resizeDirection="horizontal"
            className="note-edge-resize"
            minWidth={280}
            maxWidth={1200}
            onResizeStart={handleResizeStart}
            onResize={handleResize}
            onResizeEnd={handleResizeEnd}
          />
        ))
      )}
      <NoteCard
        note={data.note}
        fontSize={data.fontSize}
        leftPadding={data.leftPadding}
        autosaveDelayMs={data.autosaveDelayMs}
        canvasZoom={viewport.zoom}
        active={data.active}
        editing={data.editing}
        resizing={data.resizing}
        dragging={dragging}
        insertion={data.insertion}
        discardWhenEmpty={data.discardWhenEmpty}
        onUpdateNote={data.onUpdateNote}
        onNoteSaveStatusChange={data.onNoteSaveStatusChange}
        onInsertionApplied={data.onInsertionApplied}
        onActivate={data.onActivate}
        onBeginEdit={data.onBeginEdit}
        onBeginResize={data.onBeginResize}
        onEditorReady={data.onEditorReady}
        onDiscardEmpty={data.onDiscardEmpty}
        onRegisterLiveContent={data.onRegisterLiveContent}
        onCaretActivity={followCaret}
      />
    </>
  );
}
