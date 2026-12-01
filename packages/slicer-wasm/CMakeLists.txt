# ----------------------------------------------------------------
# ------------ Stripped libslic3r + bridge + CLI -> WASM ---------
# ----------------------------------------------------------------
# Standalone target compiling ONLY the FDM slice path of libslic3r plus the
# bridge (src/bridge.cpp) and CLI driver (src/slice_main.cpp), sidestepping
# the upstream two-stage native dep build. Configure via emcmake (build.sh).
#
# This is a scaffold: DROP_PATTERNS and the compile defines are the iteration
# surface (AGENTS.md "WASM Build Workflow").
cmake_minimum_required(VERSION 3.20)
project(orca_slicer_wasm CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# wasm64 throughout: Emscripten 6 emits wasm32 objects unless -m64 is
# also given at COMPILE time (the link flag alone is not enough), and wasm-ld
# refuses to mix the two. Must match the Boost archives (build-boost-wasm64.sh
# / .bat) and the final module's -m64 link flag. (-m64 is the standard spelling;
# -sMEMORY64 is deprecated and warns on every em++ invocation.)
set(WASM_TARGET wasm64)
add_compile_options(-m64)

option(WASM_THREADING "Use upstream oneTBB and Emscripten pthreads" ON)
if(WASM_THREADING)
  set(_DEPS_DEFAULT_VARIANT threaded)
else()
  set(_DEPS_DEFAULT_VARIANT serial)
endif()
set(OCCT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.work/deps/occt-8.0.1/stage-wasm64-${_DEPS_DEFAULT_VARIANT}" CACHE PATH "Staged OCCT wasm64 prefix (include/ and lib/)")
set(NLOPT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.work/deps/nlopt-2.5.0/stage-wasm64-${_DEPS_DEFAULT_VARIANT}" CACHE PATH "Staged NLopt wasm64 prefix (include/ and lib/)")
set(QHULL_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.work/deps/qhull-8.0.2/stage-wasm64-${_DEPS_DEFAULT_VARIANT}" CACHE PATH "Qhull WASM prefix")
set(EXPAT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.work/deps/expat-2.5.0/stage-wasm64-${_DEPS_DEFAULT_VARIANT}" CACHE PATH "Expat WASM prefix")
option(NEO_PROJECT_HISTORY_TEST "Build the standalone history tests" OFF)
option(NEO_MEASURE_TEST "Build the standalone Measure geometry tests" OFF)
set(CGAL_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.work/deps/cgal-6.2.1/stage-wasm64-${_DEPS_DEFAULT_VARIANT}" CACHE PATH "CGAL and numerical WASM prefix")
option(NEO_MESH_BOOLEAN_TEST "Build real MeshBoolean backend acceptance tests" OFF)
option(NEO_MESH_BOOLEAN_COMMAND_TEST "Enable Mesh Boolean command fault injection" OFF)
option(NEO_ARRANGEMENT_TEST "Build arrangement publication fault injection for rollback tests" OFF)
option(NEO_REAL_PROJECT_PROFILE "Build the dedicated real-project profiling ABI" OFF)
option(NEO_PAINTING_PROFILE "Build painting-only native timing counters" OFF)
# Debug build (build.sh/build.bat --debug or WASM_DEBUG=1): only the
# libslic3r part (slic3r_core + bridge/CLI TUs) is rebuilt with -g -O0 so the
# final module embeds DWARF for interactive source-level debugging in Chrome
# DevTools. Dependencies (Boost, oneTBB, vendored deps_core) stay -O3 release
# WITHOUT debug info — they are not recompiled. -g at link time is what keeps
# the DWARF sections inside orca_slice.wasm (no external source maps).
option(WASM_DEBUG "Build libslic3r + bridge with embedded DWARF (-g -O0); deps stay release" OFF)
# This JavaScript expression is emitted directly into the module loader.
# oneTBB and Emscripten use every logical core the runtime exposes.
set(WASM_PTHREAD_POOL_SIZE "navigator.hardwareConcurrency" CACHE STRING "Pre-created Emscripten pthread workers")
if(WASM_THREADING)
  # The compatibility shim uses this to select its std::thread-backed
  # implementation. Keep it global so every target that includes the shim sees
  # the same thread semantics as the final module.
  add_compile_definitions(ORCA_WASM_THREADING=1)
  if(NOT DEFINED TBB_ROOT OR "${TBB_ROOT}" STREQUAL "")
    message(FATAL_ERROR "TBB_ROOT must name the staged oneTBB build when WASM_THREADING=ON.")
  endif()
  set(TBB_INCLUDE_DIR "${TBB_ROOT}/include")
  set(TBB_ARCHIVE "${TBB_ROOT}/lib/libtbb.a")
  set(TBBMALLOC_ARCHIVE "${TBB_ROOT}/lib/libtbbmalloc.a")
  foreach(required_path "${TBB_INCLUDE_DIR}/tbb/tbb.h" "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
    if(NOT EXISTS "${required_path}")
      message(FATAL_ERROR "Threaded WASM build requires oneTBB artifact: ${required_path}")
    endif()
  endforeach()
  # Emscripten requires -pthread on every compilation as well as the final
  # link; putting it here covers libslic3r, vendored deps, and bridge TUs.
  add_compile_options(-pthread)
  message(STATUS "WASM threading: oneTBB (${TBB_ROOT}), pthread pool=${WASM_PTHREAD_POOL_SIZE}")
else()
  message(STATUS "WASM threading: serial TBB shim (explicit fallback)")
endif()
# One global identity macro selects fixed Neo adaptations in the Orca submodule:
# JSON-only vendor loading, Worker profile delivery, backup-manager stubs and
# the headless WASM platform/thread adaptations. No per-source policy defines.
add_compile_definitions(ORC_NEO_WASM=1)
if(WASM_DEBUG)
  message(STATUS "WASM debug: libslic3r + bridge at -g -O0 (embedded DWARF); deps stay -O3 without debug info")
endif()

if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "Configure with emcmake (Emscripten toolchain required).")
endif()

# ---- Required paths (passed by build.sh) ----
foreach(var ORCA_SRC SHIM_INCLUDE GEN_INCLUDE)
  if(NOT DEFINED ${var} OR "${${var}}" STREQUAL "")
    message(FATAL_ERROR "${var} must be set (-D${var}=...).")
  endif()
endforeach()

set(LIBSLIC3R_ROOT "${ORCA_SRC}/src/libslic3r")

# Neo owns its release identity; the pinned core owns Orca/Bambu versions.
get_filename_component(NEO_REPO_ROOT "${ORCA_SRC}/../../.." ABSOLUTE)
# find_program keeps cached paths even after an executable has been removed
# (for example, when switching from Homebrew Node to pnpm's managed Node).
# Share one host Node across identity generation and dependency verification.
if(DEFINED NEO_NODE_EXECUTABLE AND NOT EXISTS "${NEO_NODE_EXECUTABLE}")
  unset(NEO_NODE_EXECUTABLE CACHE)
  unset(NEO_NODE_EXECUTABLE)
endif()
find_program(NEO_NODE_EXECUTABLE NAMES node REQUIRED)
execute_process(COMMAND git -C "${NEO_REPO_ROOT}" rev-parse --git-path index
  OUTPUT_VARIABLE NEO_GIT_INDEX OUTPUT_STRIP_TRAILING_WHITESPACE
  COMMAND_ERROR_IS_FATAL ANY)
get_filename_component(NEO_GIT_INDEX "${NEO_GIT_INDEX}" ABSOLUTE BASE_DIR "${NEO_REPO_ROOT}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  "${NEO_REPO_ROOT}/version.json" "${NEO_REPO_ROOT}/scripts/version.mjs" "${NEO_GIT_INDEX}")
execute_process(COMMAND "${NEO_NODE_EXECUTABLE}" "${NEO_REPO_ROOT}/scripts/version.mjs" info
  OUTPUT_VARIABLE NEO_BUILD_INFO OUTPUT_STRIP_TRAILING_WHITESPACE
  RESULT_VARIABLE NEO_VERSION_RESULT ERROR_VARIABLE NEO_VERSION_ERROR)
if(NOT NEO_VERSION_RESULT EQUAL 0)
  message(FATAL_ERROR "Cannot read Neo build identity using ${NEO_NODE_EXECUTABLE} (result: ${NEO_VERSION_RESULT}): ${NEO_VERSION_ERROR}")
endif()
string(JSON NEO_VERSION GET "${NEO_BUILD_INFO}" neoVersion)
string(JSON NEO_CORE_REVISION GET "${NEO_BUILD_INFO}" coreRevision)
configure_file("${CMAKE_CURRENT_SOURCE_DIR}/src/neo_version.h.in"
  "${GEN_INCLUDE}/neo_version.h" @ONLY)
file(WRITE "${CMAKE_CURRENT_BINARY_DIR}/neo-build-info.json" "${NEO_BUILD_INFO}\n")

# Use Orca's distinct slicer and Bambu compatibility versions. Generating this
# at configure time also keeps incremental builds in sync with version.inc.
include("${ORCA_SRC}/version.inc")
set(SLIC3R_BUILD_ID "OrcaSlicer-${SoftFever_VERSION}-wasm")
set(BBL_INTERNAL_TESTING 0)
set(ORCA_CHECK_GCODE_PLACEHOLDERS 0)
configure_file("${LIBSLIC3R_ROOT}/libslic3r_version.h.in"
  "${GEN_INCLUDE}/libslic3r_version.h" @ONLY)
message(STATUS "Orca version: ${SoftFever_VERSION}; Bambu compatibility version: ${SLIC3R_VERSION}")

# ---- Source set: all libslic3r .cpp minus the dropped v1 features ----
file(GLOB_RECURSE LIBSLIC3R_SRC CONFIGURE_DEPENDS "${LIBSLIC3R_ROOT}/*.cpp")

# Denylist: dropped for the FDM v1 (pull in OpenVDB/CGAL/OCCT/networking).
# NOTE: "/Format/3mf" is intentionally NOT here — 3MF is re-added for v1
# (Format/3mf.cpp + Format/bbs_3mf.cpp; Expat is staged, miniz/fast_float are in-tree).
set(DROP_PATTERNS
  # SLA/ is dropped wholesale EXCEPT IndexedMesh.cpp: ContourZ.cpp (kept, Z
  # contouring) calls sla::IndexedMesh. The resin pipeline (supports, hollowing,
  # rasterizers) is the rest of the dir.
  "/SLA/Clustering"
  "/SLA/ConcaveHull"
  "/SLA/Pad"
  "/SLA/RasterBase"
  "/SLA/RasterToPolygons"
  "/SLA/Rotfinder"
  "/SLA/SpatIndex"
  "/SLA/SupportPointGenerator"
  "/SLA/SupportTree"      # SupportTree{,Builder,Buildsteps,Mesher}.cpp
  "OpenVDBUtils"          # OpenVDB grid conversion (hollowing)
  "Hollowing"             # OpenVDB
  "CutSurface"            # CGAL
  "/Format/svg"           # SVG->mesh needs OpenCASCADE; load_svg stubbed in stubs/format-stubs.cpp
  "/Shape/TextShape"      # OCCT font->mesh; no kept callers
  "GCodeSender"           # serial/network host control; boost::asio signal_blocker
                          # supports only Windows/POSIX, and nothing kept calls it
  "VoronoiUtilsCgal"      # CGAL Voronoi planarity diagnostics; planarity checks
                          # stubbed in stubs/voronoi-cgal-stubs.cpp
  "ObjColorUtils"         # OpenCV-based 3MF color utilities; zero kept callers
  "/CAD/"                # native design workspace; extended OCCT + SolveSpace
  "/Format/AssimpImport"  # native-only additional mesh formats (Assimp)
  "/TextureToColor/"      # native texture-to-filament conversion (CGAL)
  "/TexturePainting.cpp" # native texture painting (OpenCV + CGAL)
  "/TextureDisplacement.cpp" # native texture displacement/UV unwrap (CGAL)
  "/TextureBake/"        # native texture-displacement bake pipeline
  "TryCatchSignalSEH"     # _WIN32-only SEH (windows.h); POSIX TryCatchSignal.cpp is kept
  "Triangulation"         # CGAL constrained-Delaunay; symbols stubbed in stubs/triangulation-stub.cpp
  "PNGReadWrite"          # libpng image export; symbols stubbed in stubs/png-stub.cpp
  "PrintConfig_test"
  "TriangleMeshSlicer_test"
  "pchheader"             # precompiled-header TU; no-PCH build has zero users
)
foreach(pattern ${DROP_PATTERNS})
  list(FILTER LIBSLIC3R_SRC EXCLUDE REGEX "${pattern}")
endforeach()

# Hand-written stubs for symbols referenced from kept code but defined in
# dropped files (e.g. md5.cpp for the openssl/md5.h declarations).
file(GLOB STUB_SRC CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/stubs/*.cpp")

add_library(slic3r_core STATIC ${LIBSLIC3R_SRC} ${STUB_SRC})

if(WASM_THREADING)
  # Real oneTBB must precede the generic compatibility shim. The shim still
  # supplies the Boost.Thread compatibility surface, plus libnoise/libjpeg
  # stand-ins for dropped features.
  target_include_directories(slic3r_core PUBLIC "${TBB_INCLUDE_DIR}")
endif()
target_include_directories(slic3r_core PUBLIC
  "${SHIM_INCLUDE}"
  "${GEN_INCLUDE}"           # generated headers: libslic3r_version.h, openssl/md5.h
  "${ORCA_SRC}/src"
  "${LIBSLIC3R_ROOT}"
)
# Emscripten-built / header-only dependency includes (set by build.sh).
foreach(dep EIGEN_INCLUDE BOOST_INCLUDE CEREAL_INCLUDE)
  if(DEFINED ${dep} AND NOT "${${dep}}" STREQUAL "")
    target_include_directories(slic3r_core PUBLIC "${${dep}}")
  endif()
endforeach()
if(NOT DEFINED DRACO_INCLUDE OR "${DRACO_INCLUDE}" STREQUAL "" OR NOT EXISTS "${DRACO_INCLUDE}/draco")
  message(FATAL_ERROR "DRACO_INCLUDE must name the staged Draco include directory.")
endif()
if(NOT DEFINED DRACO_ARCHIVE OR "${DRACO_ARCHIVE}" STREQUAL "" OR NOT EXISTS "${DRACO_ARCHIVE}")
  message(FATAL_ERROR "DRACO_ARCHIVE must name the staged Draco static archive.")
endif()
target_include_directories(slic3r_core PUBLIC "${DRACO_INCLUDE}")
# In-tree vendored deps (deps_src/ inside the submodule) — the spike's proven
# include set from its per-file compile recipe.
target_include_directories(slic3r_core PUBLIC
  "${ORCA_SRC}/deps_src"
  "${ORCA_SRC}/deps_src/libigl"
  "${ORCA_SRC}/deps_src/miniz"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/include"
  "${ORCA_SRC}/deps_src/glu-libtess/include"
  "${ORCA_SRC}/deps_src/libnest2d/include"
)

# Compile defines libslic3r expects (spike-proven set + WASM guards). The
# version macros come from GEN_INCLUDE/libslic3r_version.h (configured above).
target_compile_definitions(slic3r_core PUBLIC
  USE_TBB
  TBB_USE_CAPTURED_EXCEPTION=0
  BOOST_NO_CXX98_FUNCTION_BASE
  BOOST_HAS_THREADS
  BOOST_HAS_PTHREADS
  BOOST_THREAD_PLATFORM_PTHREAD
)
if(NOT OCCT_ROOT OR NOT EXISTS "${OCCT_ROOT}/include/opencascade/Standard.hxx")
  message(FATAL_ERROR "OCCT_ROOT must name the staged OCCT wasm64 prefix (include/opencascade/Standard.hxx missing).")
endif()
# Reject stale compiler, source, patches, width or threading even in quick builds.
include("${CMAKE_CURRENT_SOURCE_DIR}/dependencies/external.cmake")
target_include_directories(slic3r_core SYSTEM PUBLIC
  "${OCCT_ROOT}/include"
  "${OCCT_ROOT}/include/opencascade"
)
# Boost.Log ABI tag: Boost.Log 2.x is a compiled library (no header-only
# mode). The Boost archives were built with -pthread (build-boost-wasm64.sh),
# so their symbols live in the v2s_mt_posix namespace. Emscripten's libc++
# defines BOOST_HAS_THREADS, but boost/config/detail/suffix.hpp undefines it
# unless a threading API is recognized (BOOST_HAS_PTHREADS); without the
# defines below every BOOST_LOG_TRIVIAL call site would compile with the
# v2s_st namespace and fail to link. The define set opts our TUs into the
# multithreaded ABI namespace while the serial artifact remains free of
# pthreads. In the threaded artifact, retained Boost.Thread compatibility calls
# use the std::thread-backed shim; the slice's primary parallel work remains
# oneTBB-owned. The only real boost::thread user (GCodeSender) is dropped, and
# utils.cpp's async_frontend.hpp include (which would pull in boost::thread) is
# guarded out under __EMSCRIPTEN__ (patch 0005).
# -Wno-missing-template-arg-list-after-template-kw: Boost 1.84 quat_traits.hpp
# uses `quat_traits<Q>::template write_element_idx(...)` where the member is
# not a template in the scalar specialization; clang 21 promotes the
# diagnostic to an error (boost/qvm via boost/geometry). Boost fixed this
# upstream post-1.84; suppress here (accepted by clang 18/20).
# WASM_DEBUG: the libslic3r part is rebuilt with -g -O0 (embedded DWARF for
# interactive source-level debugging; -O0 keeps breakpoints, stepping and
# variable inspection usable). Deps are intentionally NOT covered — see the
# option comment at the top of this file.
if(WASM_DEBUG)
  set(SLIC3R_COMPILE_OPTS -g -O0 -fexceptions -Wno-unused
      -Wno-missing-template-arg-list-after-template-kw)
else()
  set(SLIC3R_COMPILE_OPTS -O3 -fexceptions -Wno-unused
      -Wno-missing-template-arg-list-after-template-kw)
endif()
target_compile_options(slic3r_core PRIVATE ${SLIC3R_COMPILE_OPTS})
include("${CMAKE_CURRENT_SOURCE_DIR}/dependencies/cgal.cmake")
target_link_libraries(slic3r_core PUBLIC cgal_dependencies)

# ---- Vendored deps (deps_src/ inside the submodule) ----
# The upstream two-stage build compiles these as separate static libs; the
# scaffold folds the needed ones into one deps_core archive. Sources mirror
# each deps_src/<dep>/CMakeLists.txt source list. Compiled here because they
# live outside the libslic3r GLOB and the link needs them:
# miniz=3MF zip, admesh=STL load/repair, clipper2=clipping/offset/triangulation,
# glu-libtess=tesselation, mcut=mesh boolean,
# semver=Semver.hpp, qoi=thumbnail PNG. Keep in sync with upstream lists.
enable_language(C)

# Compiled independently by build-nlopt-wasm64 so CI can cache both variants.
foreach(_nlopt_file include/nlopt.h include/nlopt.hpp lib/libnlopt.a)
  if(NOT EXISTS "${NLOPT_ROOT}/${_nlopt_file}")
    message(FATAL_ERROR "Missing NLopt dependency: ${NLOPT_ROOT}/${_nlopt_file}. Run build-nlopt-wasm64 for this variant first.")
  endif()
endforeach()
add_library(nlopt STATIC IMPORTED)
set_target_properties(nlopt PROPERTIES
  IMPORTED_LOCATION "${NLOPT_ROOT}/lib/libnlopt.a"
  INTERFACE_INCLUDE_DIRECTORIES "${NLOPT_ROOT}/include")
target_link_libraries(slic3r_core PRIVATE nlopt)
# Arrange.cpp instantiates libnest2d's templates directly. The TBB backend also
# works with the serial shim; do not fall back to std::async in serial builds.
set_property(SOURCE "${LIBSLIC3R_ROOT}/Arrange.cpp" APPEND PROPERTY
  COMPILE_DEFINITIONS LIBNEST2D_THREADING_tbb)

# MCUT's Neo serial path is guarded in the committed Orca source. Its optional
# compute pool is enabled only for threaded builds, without leaking its macros
# to the other vendored libraries in deps_core.
set(MCUT_SRC
  "${ORCA_SRC}/deps_src/mcut/source/mcut.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/kernel.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/hmesh.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/math.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/bvh.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/shewchuk.c"
  "${ORCA_SRC}/deps_src/mcut/source/frontend.cpp"
  "${ORCA_SRC}/deps_src/mcut/source/preproc.cpp"
)
if(WASM_THREADING)
  set_property(SOURCE ${MCUT_SRC} APPEND PROPERTY
    COMPILE_DEFINITIONS MCUT_WITH_COMPUTE_HELPER_THREADPOOL=1)
endif()
# Preserve the vendored library's C++11 dialect and warning flags while it is
# compiled into the shared archive.
set_property(SOURCE ${MCUT_SRC} APPEND PROPERTY COMPILE_OPTIONS
  -Wall -Wextra "$<$<COMPILE_LANGUAGE:CXX>:-std=gnu++11>")

set(DEPS_CORE_SRC
  ${MCUT_SRC}
  "${ORCA_SRC}/deps_src/miniz/miniz.c"
  "${ORCA_SRC}/deps_src/admesh/connect.cpp"
  "${ORCA_SRC}/deps_src/admesh/normals.cpp"
  "${ORCA_SRC}/deps_src/admesh/shared.cpp"
  "${ORCA_SRC}/deps_src/admesh/stl_io.cpp"
  "${ORCA_SRC}/deps_src/admesh/stlinit.cpp"
  "${ORCA_SRC}/deps_src/admesh/util.cpp"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/src/clipper.engine.cpp"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/src/clipper.offset.cpp"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/src/clipper.rectclip.cpp"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/src/clipper.triangulation.cpp"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/src/clipper2_z.cpp"
  "${ORCA_SRC}/deps_src/glu-libtess/src/dict.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/geom.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/memalloc.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/mesh.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/normal.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/priorityq-heap.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/priorityq.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/render.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/sweep.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/tess.c"
  "${ORCA_SRC}/deps_src/glu-libtess/src/tessmono.c"
  "${ORCA_SRC}/deps_src/semver/semver.c"
  "${ORCA_SRC}/deps_src/qoi/qoilib.c"
)
add_library(deps_core STATIC ${DEPS_CORE_SRC})
target_include_directories(deps_core SYSTEM PRIVATE "${ORCA_SRC}/deps_src/mcut/include")

if(WASM_THREADING)
  target_include_directories(deps_core PUBLIC "${TBB_INCLUDE_DIR}")
endif()
target_include_directories(deps_core PUBLIC
  "${SHIM_INCLUDE}"
  "${GEN_INCLUDE}"
  "${ORCA_SRC}/src"
  "${LIBSLIC3R_ROOT}"
)
foreach(dep EIGEN_INCLUDE BOOST_INCLUDE CEREAL_INCLUDE)
  if(DEFINED ${dep} AND NOT "${${dep}}" STREQUAL "")
    target_include_directories(deps_core PUBLIC "${${dep}}")
  endif()
endforeach()
target_include_directories(deps_core PUBLIC
  "${ORCA_SRC}/deps_src"
  "${ORCA_SRC}/deps_src/admesh"
  "${ORCA_SRC}/deps_src/clipper2/Clipper2Lib/include"
  "${ORCA_SRC}/deps_src/glu-libtess/include"
  "${ORCA_SRC}/deps_src/miniz"
  "${ORCA_SRC}/deps_src/qoi"
  "${ORCA_SRC}/deps_src/semver"
)
# admesh's stl_io.cpp/util.cpp use boost::log/trivial.hpp — same ABI-tag
# defines as slic3r_core so the v2s_mt_posix symbols match the archives.
target_compile_definitions(deps_core PUBLIC
  BOOST_HAS_THREADS
  BOOST_HAS_PTHREADS
  BOOST_THREAD_PLATFORM_PTHREAD
)
target_compile_options(deps_core PRIVATE
  -O3 -fexceptions -Wno-unused
  -Wno-missing-template-arg-list-after-template-kw
  # glu-libtess priorityq-heap.c uses LONG_MAX without including <limits.h>
  # (compiles on other platforms only via transitive includes); wasm's libc
  # doesn't provide it. Scaffold-level fix, no submodule edit. Two separate
  # entries so the flag and header survive cmake->ninja quoting.
  -include
  limits.h
)

# ---- Module: bridge + CLI driver -> single WASM module ----
# Explicitly list every Neo bridge and CLI translation unit. Keep this source
# set outside the pinned Orca submodule; the C bridge and Worker transaction
# adapters remain Neo code.
set(ORCA_BRIDGE_SRC
  "${CMAKE_CURRENT_SOURCE_DIR}/src/height_range_filaments.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/arrangement/HeadlessArrangement.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_arrangement.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/wasm_log.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/history/InstanceIdentity.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/history/TimestampedHistory.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/painting/PaintingSession.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureGeometry.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureSession.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureService.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/PlanarCut.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutGroove.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutConnectors.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutPieces.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutSection.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_cut.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_measure.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_painting.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_state.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_preset_drafts.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_user_presets.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_config_elements.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/plate_runtime_registry.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_performance.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_filament.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_mixed_filament.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_nozzle_mapping.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_prime_tower.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_history.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_model_operations.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_height_ranges.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_layer_height.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_mesh_boolean.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_model_repair.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_profiles.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_plate.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_slicing_pipeline.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_thumbnails.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_print_submission.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_remote_print.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_project_persistence.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_scoped_config.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_buffers.cpp"
)
if(NEO_REAL_PROJECT_PROFILE)
  list(APPEND ORCA_BRIDGE_SRC
    "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_real_project_profile.cpp")
endif()
set(ORCA_SLICE_SRC
  "${CMAKE_CURRENT_SOURCE_DIR}/src/slice_main.cpp"
  ${ORCA_BRIDGE_SRC}
)
add_executable(orca_slice ${ORCA_SLICE_SRC})
if(NEO_MESH_BOOLEAN_COMMAND_TEST)
  set_property(SOURCE "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_mesh_boolean.cpp"
    APPEND PROPERTY COMPILE_DEFINITIONS NEO_MESH_BOOLEAN_COMMAND_TEST=1)
endif()
# Original Orca filename folding is independent of the wxWidgets GUI.
target_sources(orca_slice PRIVATE "${ORCA_SRC}/src/slic3r/Utils/ASCIIFolding.cpp")
if(NEO_ARRANGEMENT_TEST)
  # The test state and call sites are private to this TU; core/other bridge
  # objects retain the same layout and need not rebuild when the gate changes.
  set_property(SOURCE "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge_arrangement.cpp"
    APPEND PROPERTY COMPILE_DEFINITIONS NEO_ARRANGEMENT_TEST=1)
  message(STATUS "Arrangement test: publication fault injection enabled")
endif()
if(NEO_REAL_PROJECT_PROFILE)
  target_compile_definitions(orca_slice PRIVATE NEO_REAL_PROJECT_PROFILE=1)
  message(STATUS "Real-project profile: dedicated profiling ABI enabled")
endif()
if(NEO_PAINTING_PROFILE)
  target_compile_definitions(orca_slice PRIVATE NEO_PAINTING_PROFILE=1)
  message(STATUS "Painting profile: native timing counters enabled")
endif()
if(NEO_PROJECT_HISTORY_TEST)
  target_compile_definitions(orca_slice PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  add_executable(preset_runtime_erase_test "${CMAKE_CURRENT_SOURCE_DIR}/src/PresetRuntimeErase.test.cpp")
  target_compile_options(preset_runtime_erase_test PRIVATE -fexceptions)
  target_link_options(preset_runtime_erase_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  target_link_libraries(preset_runtime_erase_test PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")
  set_target_properties(preset_runtime_erase_test PROPERTIES SUFFIX ".cjs")
  add_executable(plate_runtime_registry_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/plate_runtime_registry.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/plate_runtime_registry.test.cpp")
  target_compile_definitions(plate_runtime_registry_test PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  target_compile_options(plate_runtime_registry_test PRIVATE -fexceptions)
  target_link_options(plate_runtime_registry_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  target_link_libraries(plate_runtime_registry_test PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")

  add_executable(timestamped_history_core_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/history/TimestampedHistory.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/history/TimestampedHistory.test.cpp")
  target_compile_definitions(timestamped_history_core_test PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  target_include_directories(timestamped_history_core_test PRIVATE "${ORCA_SRC}/deps_src")
  target_compile_options(timestamped_history_core_test PRIVATE -fexceptions)
  target_link_options(timestamped_history_core_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  set_target_properties(timestamped_history_core_test PROPERTIES SUFFIX ".cjs")

  add_executable(history_mesh_capture_test
    ${ORCA_BRIDGE_SRC}
    "${ORCA_SRC}/src/slic3r/Utils/ASCIIFolding.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/history/MeshCaptureCache.test.cpp")
  target_compile_definitions(history_mesh_capture_test PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  target_compile_options(history_mesh_capture_test PRIVATE -fexceptions)
  target_link_options(history_mesh_capture_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  target_link_libraries(history_mesh_capture_test PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")
  set_target_properties(history_mesh_capture_test PROPERTIES SUFFIX ".cjs")

  add_executable(history_instance_identity_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/history/InstanceIdentity.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/history/InstanceIdentity.test.cpp")
  target_compile_definitions(history_instance_identity_test PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  target_compile_options(history_instance_identity_test PRIVATE -fexceptions)
  target_link_options(history_instance_identity_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  target_link_libraries(history_instance_identity_test PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")
  set_target_properties(history_instance_identity_test PROPERTIES SUFFIX ".cjs")
  add_executable(painting_session_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/painting/PaintingSession.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/painting/PaintingSession.test.cpp")
  target_compile_definitions(painting_session_test PRIVATE NEO_PROJECT_HISTORY_TEST=1)
  target_compile_options(painting_session_test PRIVATE -fexceptions)
  target_link_options(painting_session_test PRIVATE -m64 -fexceptions -sDISABLE_EXCEPTION_CATCHING=0
    -sEXIT_RUNTIME=1 -sASSERTIONS=1)
  target_link_libraries(painting_session_test PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")
  set_target_properties(painting_session_test PROPERTIES SUFFIX ".cjs")
endif()
# The bridge's error contract leans on C++ exceptions (nlohmann type_error,
# std::runtime_error from the slice path) being caught inside the bridge —
# emcc's default is -fignore-exceptions, which compiles try/catch blocks
# OUT; a throw then unwinds into JS as an uncatchable CppException even
# though -sDISABLE_EXCEPTION_CATCHING=0 keeps the runtime machinery alive.
# The libslic3r/deps TUs get -fexceptions from their own targets; the
# executable's TUs need it explicitly (the -fexceptions in
# target_link_options below is link-time only). M4 probe section 4: the
# nlohmann throw escaped orc_init's catches exactly because of this.
if(WASM_DEBUG)
  # Bridge/CLI TUs get the same -g -O0 as libslic3r (see slic3r_core above).
  target_compile_options(orca_slice PRIVATE -fexceptions -g -O0)
else()
  target_compile_options(orca_slice PRIVATE -fexceptions)
endif()
target_link_libraries(orca_slice PRIVATE slic3r_core deps_core "${DRACO_ARCHIVE}")
set(OCCT_TOOLKITS
  TKDESTEP TKDE TKXCAF TKXSBase
  TKVCAF TKCAF TKLCAF TKCDF TKV3d TKService TKMesh TKBO TKPrim TKHLR
  TKShHealing TKTopAlgo TKGeomAlgo TKBRep TKGeomBase TKG3d TKG2d TKMath TKernel
)
foreach(toolkit IN LISTS OCCT_TOOLKITS)
  set(toolkit_archive "${OCCT_ROOT}/lib/lib${toolkit}.a")
  if(NOT EXISTS "${toolkit_archive}")
    message(FATAL_ERROR "OCCT_ROOT is missing staged archive ${toolkit_archive}")
  endif()
  list(APPEND OCCT_ARCHIVES "${toolkit_archive}")
endforeach()
target_link_libraries(orca_slice PRIVATE
  -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group
)
if(NEO_PROJECT_HISTORY_TEST)
  target_link_libraries(preset_runtime_erase_test PRIVATE
    -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group)
  target_link_libraries(history_mesh_capture_test PRIVATE
    -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group
  )
  target_link_libraries(history_instance_identity_test PRIVATE
    -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group
  )
  target_link_libraries(painting_session_test PRIVATE
    -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group
  )
  target_link_libraries(plate_runtime_registry_test PRIVATE
    -Wl,--start-group ${OCCT_ARCHIVES} -Wl,--end-group
  )
endif()
if(WASM_THREADING)
  target_link_libraries(orca_slice PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
  if(NEO_PROJECT_HISTORY_TEST)
    target_link_libraries(preset_runtime_erase_test PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
    target_link_libraries(history_mesh_capture_test PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
    target_link_libraries(history_instance_identity_test PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
    target_link_libraries(painting_session_test PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
    target_link_libraries(plate_runtime_registry_test PRIVATE "${TBB_ARCHIVE}" "${TBBMALLOC_ARCHIVE}")
  endif()
endif()
# Boost static archives (Emscripten-built wasm64, build-boost-wasm64.sh):
# libslic3r objects reference boost::filesystem / boost::regex / boost::log
# (v2s_mt_posix ABI — the archives were built with -pthread) / etc. Grouped
# because wasm-ld is a single-pass linker (cross-archive references).
file(GLOB BOOST_ARCHIVES "${BOOST_INCLUDE}/stage-wasm64/lib/libboost_*.a")
if(BOOST_ARCHIVES)
  target_link_libraries(orca_slice PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
  if(NEO_PROJECT_HISTORY_TEST)
    target_link_libraries(preset_runtime_erase_test PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
    target_link_libraries(history_mesh_capture_test PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
    target_link_libraries(history_instance_identity_test PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
    target_link_libraries(painting_session_test PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
    target_link_libraries(plate_runtime_registry_test PRIVATE -Wl,--start-group ${BOOST_ARCHIVES} -Wl,--end-group)
  endif()
endif()
set_target_properties(orca_slice PROPERTIES OUTPUT_NAME "orca_slice" SUFFIX ".js")
# Link optimization: debug replaces -O3 with -O0 -g. -g at LINK time is what
# embeds the DWARF sections in the final .wasm (no -gsource-map, no external
# files); -O0 skips heavy wasm-opt so the debug info survives in place.
set(ORCA_LINK_OPTIMIZE -O3)
if(WASM_DEBUG)
  set(ORCA_LINK_OPTIMIZE -O0 -g)
endif()
set(ORCA_RUNTIME_EXPORTS callMain FS ccall cwrap UTF8ToString HEAPU8 addFunction removeFunction getExceptionMessage)
if(WASM_THREADING)
  # Emscripten 6.0.13 removed FS.filesystems; expose the linked backend directly.
  list(APPEND ORCA_RUNTIME_EXPORTS NODEFS)
endif()
list(JOIN ORCA_RUNTIME_EXPORTS "," ORCA_RUNTIME_EXPORTS)
target_link_options(orca_slice PRIVATE
  ${ORCA_LINK_OPTIMIZE}
  -fexceptions
  -m64
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sINITIAL_MEMORY=64MB
  # Emscripten's wasm64 default caps a growing heap at 2 GiB. Large native
  # 3MF projects can exceed that during slicing. Chromium's memory64 shared
  # WebAssembly.Memory accepts at most 262144 64 KiB pages (16 GiB); keep the
  # link ceiling at that tested browser limit.
  -sMAXIMUM_MEMORY=16GB
  # Emscripten's default stack is 64KB. libslic3r's deep call chains (G-code
  # export nests the ~34KB GCode object plus recursive geometry passes) exceed
  # that, overflowing the stack region down into the .bss globals below it
  # (observed: locale facet id statics clobbered -> std::locale crash in
  # tm2str). 8MB gives generous headroom; with ALLOW_MEMORY_GROWTH the heap
  # simply starts higher.
  -sSTACK_SIZE=8388608
  -sEXIT_RUNTIME=0
  -sINVOKE_RUN=0
  -sFORCE_FILESYSTEM=1
  # HEAPU8: the bridge's binary-buffer contract (design §Bridge API: bytes
  # cross via _malloc/_free + HEAPU8 views) requires the JS side to see the
  # heap view; the bridge smoke stages model bytes through it.
  # addFunction/removeFunction: the progress-callback handoff (orc_
  # set_async_task_callback takes a JS function via the wasm function table;
  # ALLOW_TABLE_GROWTH above makes dynamic allocation safe).
  # getExceptionMessage: M4 diag — decodes a CppException's excPtr into the
  # thrown type name (bridge probe); kept in the export list for CI probes.
  "-sEXPORTED_RUNTIME_METHODS=${ORCA_RUNTIME_EXPORTS}"
  # _main must be exported too: callMain is only generated when main is
  # kept (Emscripten 6 drops it otherwise, breaking Module.callMain).
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free
  -sDISABLE_EXCEPTION_CATCHING=0
  -sALLOW_TABLE_GROWTH=1
)
if(WASM_DEBUG)
  # Runtime assertions are the default at -O0, but kept explicit here so a
  # future link-flag edit (e.g. raising the optimization level) cannot
  # silently strip them from a debug build.
  target_link_options(orca_slice PRIVATE -sASSERTIONS=1)
endif()
if(WASM_THREADING)
  target_link_options(orca_slice PRIVATE
    -pthread
    # The shared threaded artifact keeps MEMFS in browsers. Electron may
    # explicitly mount its session temporary directory through NODEFS.
    -lnodefs.js
    "-sPTHREAD_POOL_SIZE=${WASM_PTHREAD_POOL_SIZE}"
    # dlmalloc has a single global lock; mimalloc has per-thread allocation
    # contexts and avoids making TBB's allocation-heavy passes serialize.
    -sMALLOC=mimalloc
  )
endif()
# Only non-profile runtime resources may be
# preloaded. Profile packages are fetched and installed into MEMFS by JS.
set(_mix_recipes "${CMAKE_CURRENT_SOURCE_DIR}/cpp/resources/filament_mixing/standard_color_recipes.json")
target_link_options(orca_slice PRIVATE "--preload-file=${_mix_recipes}@/filament_mixing/standard_color_recipes.json")
set_property(TARGET orca_slice APPEND PROPERTY LINK_DEPENDS "${_mix_recipes}")
foreach(_pf IN LISTS PRELOAD_FILES)
  if(NOT "${_pf}" STREQUAL "")
    if("${_pf}" MATCHES "resources[/\\]profiles|/profiles@")
      message(FATAL_ERROR "Profile resources must be packaged separately; do not pass --preload-file for profiles")
    endif()
    target_link_options(orca_slice PRIVATE "--preload-file=${_pf}")
  endif()
endforeach()

set_property(TARGET orca_slice APPEND PROPERTY LINK_DEPENDS
  "${NEO_REPO_ROOT}/scripts/artifact-version.mjs")
add_custom_command(TARGET orca_slice POST_BUILD
  COMMAND "${NEO_NODE_EXECUTABLE}" "${NEO_REPO_ROOT}/scripts/artifact-version.mjs" stamp
    "${CMAKE_CURRENT_BINARY_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/neo-build-info.json"
  VERBATIM)

# A real algorithm/linkage probe, separate from the product ABI. Building the
# scaffold's default target includes this executable; it can also be selected
# explicitly for the fast arrange-only loop.
get_target_property(_core_test_libraries orca_slice LINK_LIBRARIES)
add_executable(arrangement_core_test "${CMAKE_CURRENT_SOURCE_DIR}/src/arrangement/ArrangementCore.test.cpp")
add_executable(headless_arrangement_test "${CMAKE_CURRENT_SOURCE_DIR}/src/arrangement/HeadlessArrangement.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/height_range_filaments.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/arrangement/HeadlessArrangement.test.cpp")
add_executable(planar_cut_test EXCLUDE_FROM_ALL
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutGroove.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutConnectors.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutPieces.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/CutSection.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/PlanarCut.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/PlanarCut.test.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/cut/StagedPlanarCut.test.cpp")
foreach(_core_test arrangement_core_test headless_arrangement_test planar_cut_test)
  target_compile_options(${_core_test} PRIVATE -fexceptions)
  target_link_libraries(${_core_test} PRIVATE ${_core_test_libraries})
  target_link_options(${_core_test} PRIVATE -m64 -O2 -fexceptions
    -sDISABLE_EXCEPTION_CATCHING=0 -sEXIT_RUNTIME=1
    -sASSERTIONS=1 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=8388608)
  set_target_properties(${_core_test} PROPERTIES SUFFIX ".cjs")
  if(WASM_THREADING)
    target_link_options(${_core_test} PRIVATE -pthread -sPTHREAD_POOL_SIZE=4)
  endif()
endforeach()
if(NOT PRELOAD_FILES)
  if(DEFINED PRELOAD_FILE AND NOT "${PRELOAD_FILE}" STREQUAL "")
    target_link_options(orca_slice PRIVATE "--preload-file=${PRELOAD_FILE}")
  endif()
endif()

# Optional real numerical/wrapper execution, with the production library closure.
if(NEO_MESH_BOOLEAN_TEST)
  get_target_property(_boolean_test_libraries orca_slice LINK_LIBRARIES)
  add_executable(mesh_boolean_backend_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/mesh-boolean/MeshBooleanBackend.test.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/mesh-boolean/NumericalBackend.test.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/mesh-boolean/McutContext.test.cpp")
  target_link_libraries(mesh_boolean_backend_test PRIVATE ${_boolean_test_libraries} cgal_dependencies)
  target_include_directories(mesh_boolean_backend_test PRIVATE "${ORCA_SRC}/deps_src/mcut/include")
  target_compile_options(mesh_boolean_backend_test PRIVATE -fexceptions)
  target_link_options(mesh_boolean_backend_test PRIVATE -m64 -O2 -fexceptions
    --no-entry -sDISABLE_EXCEPTION_CATCHING=0 -sEXIT_RUNTIME=0 -sINVOKE_RUN=0
    -sASSERTIONS=1 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=8388608
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node
    -sEXPORTED_RUNTIME_METHODS=HEAPU8)
  if(WASM_THREADING)
    # This synchronous stress suite retains TBB's workers while libigl starts
    # another hardware-sized group, or while two MCUT contexts coexist.
    # A blocked browser Worker cannot initialize dynamically added pthreads.
    # Reserve both groups here; the production pool remains configured above.
    target_link_options(mesh_boolean_backend_test PRIVATE -pthread
      "-sPTHREAD_POOL_SIZE=Math.max(8,2*(navigator.hardwareConcurrency||1))")
  endif()
  set_target_properties(mesh_boolean_backend_test PROPERTIES SUFFIX ".mjs")
endif()

if(NEO_MEASURE_TEST)
  get_target_property(_measure_test_libraries orca_slice LINK_LIBRARIES)
  add_executable(measure_geometry_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureGeometry.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureGeometry.test.cpp")
  add_executable(measure_session_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureGeometry.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureSession.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureSession.test.cpp")
  add_executable(measure_service_test
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureGeometry.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureSession.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureService.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/measure/MeasureService.test.cpp")
  foreach(_measure_test measure_geometry_test measure_session_test measure_service_test)
    target_link_libraries(${_measure_test} PRIVATE ${_measure_test_libraries})
    target_compile_options(${_measure_test} PRIVATE -fexceptions)
    target_link_options(${_measure_test} PRIVATE -m64 -O2 -fexceptions
      -sDISABLE_EXCEPTION_CATCHING=0 -sEXIT_RUNTIME=1 -sASSERTIONS=1
      -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=8388608)
    if(WASM_THREADING)
      target_link_options(${_measure_test} PRIVATE -pthread -sPTHREAD_POOL_SIZE=8)
    endif()
    set_target_properties(${_measure_test} PROPERTIES SUFFIX ".cjs")
  endforeach()
endif()
