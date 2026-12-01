# Workspace Prepare and Preview Modes

**Date:** 2026-08-31

**Status:** Delivered shared Prepare/Preview workspace behavior.

**Scope:** Split the shared application workspace into distinct Prepare and
Preview presentations while retaining one shared sidebar and the existing
shared Electron/Web application architecture.

## 1. Navigation

The application has one `AppTab` union containing `home`, `prepare`, `preview`,
and `device`. `activeTab` is the sole top-level route; retained workspace
presentation is separate local state, not another page route or a global store.

- **Home** is an independent, currently blank page.
- **Prepare** and **Preview** are the two workspace presentations. Workspace
  receives the retained Prepare/Preview mode and owns their presentation boundary.
- **Device** remains independent of the workspace.

Every top-level page remains mounted for the ready application's lifetime.
Inactive pages are hidden and inert, never unmounted, to preserve state and make
switching immediate. Thus Home being active never destroys the Workspace; it
only hides its sidebar and viewport.

App owns `activeTab: AppTab` for page routing and retains the last Prepare/Preview
mode independently. Selecting Prepare or Preview updates that mode; Home and
Device only hide the mounted Workspace. They do not change scene mode, remove
action controls, or release Preview projection/layer/text controls. Returning
to the same mode preserves its component instances and local state. Workspace
requests a tab change through a callback when an action must open Preview.

After runtime startup, the application opens Home by default.

## 2. Shared Sidebar and Viewport Lifetime

Prepare and Preview reuse the same mounted sidebar DOM. Switching modes must
not remount it or discard its UI state (scroll position, expanded rows, open
editor state, and other component-local state). The viewport's WebGL Canvas,
camera, and OrbitControls also stay mounted across the switch: changing tabs
must not change the camera position, direction, projection, or zoom.

The sidebar remains fully functional in Preview:

- Object List selection and all Object List commands remain available.
- Slice/profile settings remain editable.
- Transform panels remain part of the same sidebar. Entering Preview closes the
  active gizmo, so the existing gizmo-gated transform inputs naturally hide.

Any sidebar change that invalidates the slice result immediately clears the
visible G-code preview but does not navigate away from Preview.

## 3. Prepare

Prepare is the model-editing presentation. It renders model geometry with its
ordinary selection visuals and allows all existing viewport model interactions,
including picking, selection, box selection, body dragging, gizmos, viewport
context menus, and viewport keyboard editing shortcuts.

Prepare never displays G-code preview UI: no toolpath, layer scrubber, or other
G-code-preview controls.

### 3.1 Selected model silhouettes

Selected ordinary and MMU-painted model volumes show a drei `Outlines`
silhouette in Prepare. Deselecting removes it; returning from Preview restores
the current selection's outlines. Outlines inherit model transforms and follow
the visible model's opacity, including unprintable parts. Wipe-tower bands and
plate thumbnails do not receive this model-selection effect.

The pinned Orca reference is `GLVolume::render_with_outline` in `3DScene.cpp`:
its gouraud/phong vertex shaders expand by 3 framebuffer pixels, and their
`getBackfaceColor` chooses RGB (0.11, 0.165, 0.208) above shaded luminance 0.75,
otherwise RGB (0.988, 0.988, 0.988). Neo uses the same 3-pixel width and rounded
sRGB colours (`#1c2a35` / `#fcfcfc`) with tone mapping disabled.

Neo chooses contrast from the selected fill before lighting. Painted models use
the first occupied colour group. Before drawing each expanded hull, Neo renders
the source volume into a depth texture shared across selections. A fragment can
extend into the background or across a visible depth break. On a continuous
wall, this suppresses the internal caps where reassigned Cut pieces meet.
The main framebuffer's depth test handles foreground objects. Orca also uses
per-fragment contrast, stencil and per-sample MSAA coverage.

In the installed drei version, `screenspace=false` selects pixel offsets;
`screenspace=true` selects world-unit extrusion. The outline uses a private,
non-indexed copy of the original model geometry with uniform per-face normals;
`angle=0` preserves those normals. Reusing averaged source normals can fold the
expanded hull into the surface and expose internal triangle streaks. Painted
models also use the original model geometry so paint splits cannot affect the
silhouette. Each selected volume draws its original surface into the depth
target and its expanded hull into the viewport. Its private expanded geometry
stores three positions and three normals per triangle.
Private geometry is disposed on replacement or deselection; materials are
disposed on deselection. The inner
outline mesh disables raycasting and depth writes; model BVH picking and paint
groups remain authoritative. Both hosts share this implementation, with no
runtime/WASM protocol changes or new mobile input behavior.

Verification covers the luminance threshold, actual ordinary/painted scene
outline parameters, source geometry isolation, uniform triangle normals,
selection/deselection, painted-model dragging, and the primary Electron
import/slice/preview/export flow. Real WASM import of the bundled
`3DBenchy.drc` verifies per-face outline normals and provides inspected roof/side
screenshots with the planar triangle streaks removed. Electron also cuts Benchy
at Z = 24 mm after reassigning the roof, then checks selected pixels across
both cabin pillars. The repository unit suite and typechecks pass. Native-Orca
pixel comparison and Web E2E remain outside the completed validation.

## 4. Preview

Model shells have their Preview opacity from the first visible WebGL frame.
Opening Preview from hidden Home/Device first renders the Preview presentation
while Workspace is hidden, then completes navigation after that frame. Do not
show a cached opaque Prepare frame or temporarily hide the Canvas after the
tab becomes visible. Canvas, camera, geometry and selection remain mounted.

Preview is a G-code-inspection presentation. It still renders the loaded model,
but in an unselected semi-transparent appearance corresponding to OrcaSlicer.
It preserves Prepare's ordinary unselected material and per-part colours; only
the shell opacity changes to `0.15`, matching upstream `GCodeViewer`'s default.
When available, the G-code toolpath renders after the shell, above the model,
and is never occluded by it.

The viewport stays navigable in Preview:

- orbit, pan, zoom, and the orientation/view gizmo remain available;
- model picking, selection, box selection, body dragging, gizmo interaction,
  viewport right-click menus, and viewport editing keyboard shortcuts are all
  disabled;
- Web's browser-native context menu remains suppressed over the canvas, so a
  Preview right-click only serves the allowed camera-pan gesture and never
  exposes a replacement host menu;
- the gizmo toolbar is hidden and any active gizmo closes when Preview opens;
- selection bounds and selection highlighting never render, even if sidebar
  actions change the underlying shared selection.

The sidebar selection remains intact while Preview suppresses its viewport
representation. Returning to Prepare restores the normal viewport selection
presentation. If the user changes the selection in Object List while Preview is
active, Prepare shows that newest selection when it is next opened.

## 5. Preview Entry and Slice Lifecycle

Preview follows OrcaSlicer's entry semantics adapted to the existing explicit
slice workflow:

- Preview is accessible with no loaded model and shows an empty, read-only
  preview surface.
- Entering Preview with a model whose result is absent or invalid automatically
  starts slicing and immediately changes to Preview.
- Entering Preview during an existing slice changes to Preview and observes the
  same in-flight job; it never starts a second slice.
- A slice failure leaves the application in Preview and presents its diagnostic
  body through [workspace notifications](Application%20Shell.md#persistent-workspace-notifications)
  below the Slice action area. The bottom bar retains slice state without
  duplicating diagnostic bodies; dismissing a toast does not clear the failure.
- If a sidebar edit invalidates a result while Preview is active, old toolpath
  data is cleared immediately. A user may reslice through the Slice command.
  Re-selecting an already active Preview tab does not create a reslice request.
- Invoking the existing viewport split-action Slice command from Prepare also immediately
  changes to Preview; it uses the same single slice task and result lifecycle.

Without a valid result, Preview retains the semi-transparent model and does
not display stale toolpaths. The current split-action progress/cancellation
surface is defined in [Application Shell](Application%20Shell.md), and per-plate
loading, result activation and task errors follow
[Per-Plate Print Architecture](Per-Plate%20Print%20Architecture.md).

## 6. Global Action Visibility

Home and Device render no Slice, Export, Send, or Send & Print action area in
the viewport controls. The action area remains part of the Prepare/Preview experience.
Changing to Home or Device never cancels an in-flight slice: the shared runtime
task continues and its status remains available when the user returns.

File-menu Add Model and Clear Scene are enabled only in Prepare and disabled in
Home, Preview, and Device. Slice is enabled only in Prepare or Preview when no
valid slice result exists. Export G-code, Send, and Send & Print are available
in either Prepare or Preview whenever a valid result exists; they do not require
the Preview tab. A File-menu Slice command in Prepare follows the same flow as
the viewport split-action Slice command: it immediately enters Preview and starts the
single shared slice task.

The shared `MenuStateSnapshot` carries the current `activeTab`, so the native
Electron menu and the HTML titlebar derive identical command enablement. The
command dispatcher re-reads that snapshot at invocation time and rejects stale
or disabled Add Model, Clear Scene, and Slice requests; UI disabled state alone
is not a security or correctness boundary.

## 7. Preview Feature Scope

The delivered inspector includes legends, feature/action filters, layer and
move ranges, statistics, current-move inspection and paged G-code text. Its
read-only contract is specified by [G-code Preview v2](G-code%20Preview%20v2.md)
and [GPU Streaming Renderer](G-code%20Preview%20GPU%20Streaming%20Renderer.md).
[Application Shell](Application%20Shell.md) owns current sidebar/overlay layout.
Layer-event editing remains deferred.

## 8. Implementation Architecture

The selected implementation direction is explicit Prepare and Preview content
trees within a shared Workspace shell, rather than a single scene with only
visual CSS toggles. The shell preserves the sidebar DOM and shared camera/state;
the mode-specific viewport content prevents Preview from mounting model-editing
surfaces in the first place. A small local policy at the Workspace/Viewport
boundary guards every viewport-only interaction path. No global mode store is
introduced.

Workspace owns the lifetime of `SceneInteractionController`, `useModelLoader`,
and `useSliceResult`. Prepare and Preview consume these same long-lived scene
and result resources, so tab switching cannot reload the model, reset the shared
selection, or fetch the same slice result again.

Workspace also owns a local, non-reactive slice coordinator. The viewport split-action
Slice action, File-menu Slice action, and an actual transition into Preview all
use this one coordinator. It records a request before the existing slice helper
awaits model-transform synchronization, so concurrent entry points cannot start
duplicate worker tasks. It is not a second tab/mode state and it does not move
`useSliceResult` to App.

The coordinator is reached from App through a ref-backed callback only; App
continues to own `activeTab` as the sole routing state. Menu state is derived
from that tab and the current slicer/result stores, while the long-lived
Workspace resources remain outside the menu policy.

## 9. Verification Requirements

Shared unit/integration coverage must verify:

- `AppTab` has exactly `home | prepare | preview | device`; startup selects
  Home; all top-level page roots stay mounted while inactive roots are hidden
  and inert.
- Home is blank and Home/Device hide the top action area. File-menu command
  enablement follows §6, including Preview-only disabling of Add Model and
  Clear Scene.
- Prepare renders no toolpath/layer controls and retains all existing viewport
  selection, drag, gizmo, context-menu, and keyboard behaviour.
- Preview hides the gizmo toolbar, closes an armed gizmo, suppresses model
  selection visuals, disables every viewport model-edit interaction and native
  browser context menu, while retaining camera navigation and Object List-driven
  selection persistence.
- Preview shells preserve unselected colours at alpha `0.15`; a toolpath is
  rendered in front of and without depth occlusion by those shells.
- Switching Prepare and Preview preserves the Canvas, camera, OrbitControls,
  model resource collection, slice-result resource, sidebar DOM state, and
  selection; switching to Home/Device likewise does not unmount top-level
  pages.
- Entering Preview with no result starts exactly one slice and changes tab
  immediately; the viewport split-action and File-menu Slice actions do the same.
  Entering during a running slice joins it, failures remain on Preview, and an
  edit-induced invalidation clears the toolpath without navigation.
- A slice continues while Home or Device is active and becomes available on a
  later return to Preview.

Desktop and Web Playwright coverage must exercise the same flow in their
respective mock/real-artifact suites. The existing full flow should be updated
from “slice → preview” as an incidental render condition to explicit tab and
interaction assertions; Web coverage runs in both threaded and serial modes.
