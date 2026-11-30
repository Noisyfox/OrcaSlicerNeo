// Model editing and geometry operations for the Neo WASM bridge.
#include "bridge_model_operations.hpp"
#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <limits>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <tuple>
#include <utility>
#include <vector>
#include <emscripten/emscripten.h>
#include "bridge_buffers.hpp"
#include "bridge_height_ranges.hpp"
#include "bridge_plate.hpp"
#include "bridge_performance.hpp"
#include "bridge_prime_tower.hpp"
#include "libslic3r/Format/bbs_3mf.hpp"
#include "libslic3r/PrintConfig.hpp"
#include "libslic3r/TriangleMesh.hpp"
using namespace Slic3r;
using nlohmann::json;
using Neo::Bridge::state;
using namespace Neo::Bridge::ModelOperations;
using namespace Neo::Bridge::PlateSession;
namespace {
char* dup_json(const std::string& text) {
    char* result = static_cast<char*>(std::malloc(text.size() + 1));
    if (!result) return nullptr;
    std::memcpy(result, text.data(), text.size());
    result[text.size()] = '\0';
    return result;
}
char* error_json(const std::string& message) {
    return dup_json(json{{"ok", false}, {"error", message}}.dump());
}
std::string sanitized_model_basename(const char* filename, const char* ext) {
    std::string name = filename ? filename : "";
    const auto slash = name.find_last_of("\\/");
    if (slash != std::string::npos) name.erase(0, slash + 1);
    for (char& c : name) {
        const unsigned char uc = static_cast<unsigned char>(c);
        if (!(std::isalnum(uc) || c == '.' || c == '_' || c == '-')) c = '_';
    }
    const std::string fallback_ext = ext && *ext ? ext : "stl";
    if (name.empty() || name == "." || name == "..") name = "uploaded_model." + fallback_ext;
    if (name.find_last_of('.') == std::string::npos) name += "." + fallback_ext;
    return name;
}
}

extern "C" {
static json transform_json(const Slic3r::Geometry::Transformation& transformation);
}

namespace Slic3r::Neo::Bridge::ModelOperations {
std::uint64_t paint_facet_decode_count = 0;
std::uint64_t paint_resource_hash_count = 0;

std::size_t model_instance_count(const Model& model) {
    std::size_t count = 0;
    for (const ModelObject* object : model.objects) count += object->instances.size();
    return count;
}
ModelObject* append_model_object_geometry(Model& destination, const ModelObject& source) {
    ModelObject* object = destination.add_object();
    object->name = source.name; object->module_name = source.module_name;
    object->input_file = source.input_file; object->printable = source.printable;
    object->auto_drop = source.auto_drop;
    object->origin_translation = source.origin_translation;
    if (const auto* extruder = dynamic_cast<const ConfigOptionInt*>(source.config.option("extruder"));
        extruder != nullptr && extruder->value > 0)
        object->config.set_key_value("extruder", new ConfigOptionInt(extruder->value));
    for (const ModelVolume* volume : source.volumes) {
        TriangleMesh empty_mesh;
        ModelVolume* added = object->add_volume(std::move(empty_mesh), volume->type());
        std::shared_ptr<const TriangleMesh> shared_mesh = volume->get_mesh_shared_ptr();
        added->set_mesh(shared_mesh); added->name = volume->name;
        added->source = volume->source; added->set_material_id(volume->material_id());
        added->set_transformation(volume->get_transformation());
    }
    for (const ModelInstance* instance : source.instances) object->add_instance(*instance);
    return object;
}
std::optional<std::size_t> to_object_id(const double v) {
    if (!std::isfinite(v) || v < 1.0 || std::floor(v) != v) return std::nullopt;
    return static_cast<std::size_t>(v);
}
std::optional<std::vector<std::size_t>> parse_positive_id_array(const json& j) {
    if (!j.is_array() || j.empty()) return std::nullopt;
    std::vector<std::size_t> out; out.reserve(j.size());
    for (const auto& item : j) {
        if (!item.is_number()) return std::nullopt;
        const double v = item.get<double>();
        if (!std::isfinite(v) || v < 1.0 || std::floor(v) != v) return std::nullopt;
        const std::size_t id = static_cast<std::size_t>(v);
        if (std::find(out.begin(), out.end(), id) == out.end()) out.push_back(id);
    }
    return out;
}
ModelObject* find_object_by_id(const std::size_t id) {
    for (auto& object : state().model.objects) if (object->id().id == id) return object;
    return nullptr;
}
ModelVolume* find_volume_by_id(const std::size_t id) {
    for (auto& object : state().model.objects)
        for (auto& volume : object->volumes) if (volume->id().id == id) return volume;
    return nullptr;
}
ModelInstance* find_instance_by_id(const std::size_t id) {
    for (auto& object : state().model.objects)
        for (auto& instance : object->instances) if (instance->id().id == id) return instance;
    return nullptr;
}
void append_instance_ids(const ModelObject& object, std::set<std::size_t>& ids) {
    for (const auto* instance : object.instances)
        ids.insert(instance->id().id);
}
void append_instance_ids(const ModelObjectPtrs& objects, std::set<std::size_t>& ids) {
    for (const auto* object : objects)
        if (object != nullptr) append_instance_ids(*object, ids);
}
const char* volume_type_string(const ModelVolumeType type) {
    switch (type) {
        case ModelVolumeType::MODEL_PART: return "model_part";
        case ModelVolumeType::NEGATIVE_VOLUME: return "negative_volume";
        case ModelVolumeType::PARAMETER_MODIFIER: return "parameter_modifier";
        case ModelVolumeType::SUPPORT_BLOCKER: return "support_blocker";
        case ModelVolumeType::SUPPORT_ENFORCER: return "support_enforcer";
        default: return "model_part";
    }
}
std::optional<ModelVolumeType> volume_type_from_string(const std::string& value) {
    if (value == "model_part") return ModelVolumeType::MODEL_PART;
    if (value == "negative_volume") return ModelVolumeType::NEGATIVE_VOLUME;
    if (value == "parameter_modifier") return ModelVolumeType::PARAMETER_MODIFIER;
    if (value == "support_blocker") return ModelVolumeType::SUPPORT_BLOCKER;
    if (value == "support_enforcer") return ModelVolumeType::SUPPORT_ENFORCER;
    return std::nullopt;
}
json model_structure_json_filtered(const std::set<std::size_t>* object_ids) {
    json objects = json::array();
    for (size_t oi = 0; oi < state().model.objects.size(); ++oi) {
        const auto& object = state().model.objects[oi];
        if (object_ids != nullptr && object_ids->find(object->id().id) == object_ids->end()) continue;
        json volumes = json::array();
        for (size_t vi = 0; vi < object->volumes.size(); ++vi) {
            const auto& volume = object->volumes[vi];
            volumes.push_back(json{{"id", volume->id().id}, {"index", vi}, {"name", volume->name},
                {"type", volume_type_string(volume->type())}, {"isSplittable", volume->is_splittable()}});
            if (object->is_cut() && volume->is_cut_connector()) volumes.back()["cutConnector"] = true;
            const auto& stats = volume->mesh().stats();
            if (!stats.manifold() || stats.repaired())
                volumes.back()["meshWarning"] = {{"openEdges", stats.open_edges},
                                                 {"repairedErrors", volume->get_repaired_errors_count()}};
        }
        json instances = json::array();
        for (size_t ii = 0; ii < object->instances.size(); ++ii) {
            const auto& instance = object->instances[ii];
            instances.push_back(json{{"id", instance->id().id}, {"index", ii}, {"printable", instance->printable}});
        }
        objects.push_back(json{{"id", object->id().id}, {"index", oi}, {"name", object->name},
            {"printable", object->printable}, {"autoDrop", object->auto_drop}, {"isCut", object->is_cut()}, {"instanceCount", object->instances.size()},
            {"volumes", std::move(volumes)}, {"instances", std::move(instances)}});
        if (object->is_cut() && object->volumes.size() == 1 && object->volumes[0]->is_cut_connector()
            && object->volumes[0]->cut_info.connector_type == CutConnectorType::Dowel)
            objects.back()["standaloneDowel"] = true;
        if (object->layer_height_profile.get().size() > 4)
            objects.back()["hasVariableLayerHeight"] = true;
        if (!object->layer_config_ranges.empty())
            objects.back()["heightRanges"] = Neo::Bridge::HeightRanges::rows(*object);
    }
    return objects;
}

json model_structure_json() {
    return model_structure_json_filtered(nullptr);
}

struct ModelGeometryReply {
    json value;
    std::vector<MallocBuffer> buffers;

    void transfer_buffers() {
        for (MallocBuffer& buffer : buffers) buffer.release();
    }
};

void hash_byte(std::uint64_t& hash, const std::uint8_t byte) {
    hash ^= byte;
    hash *= 1099511628211ull;
}

void hash_u64(std::uint64_t& hash, const std::uint64_t value) {
    for (unsigned shift = 0; shift < 64; shift += 8)
        hash_byte(hash, static_cast<std::uint8_t>(value >> shift));
}

void hash_float(std::uint64_t& hash, const float value) {
    std::uint32_t bits = 0;
    static_assert(sizeof(bits) == sizeof(value), "WASM model geometry expects 32-bit floats");
    std::memcpy(&bits, &value, sizeof(bits));
    hash_u64(hash, bits);
}

std::string hash_paint_resource(const std::size_t volume_id,
                                const ModelVolume& volume) {
    // Include the original mesh and raw annotation. A volume
    // ID may be restored from history, while either mesh or facet data can
    // have changed since its previous renderer resource was retained.
    ++paint_resource_hash_count;
    std::uint64_t hash = 14695981039346656037ull;
    hash_u64(hash, volume_id);
    hash_u64(hash, volume.mmu_segmentation_facets.timestamp());
    const auto& source = volume.mesh().its;
    hash_u64(hash, source.vertices.size());
    for (const auto& vertex : source.vertices) {
        hash_float(hash, vertex.x());
        hash_float(hash, vertex.y());
        hash_float(hash, vertex.z());
    }
    hash_u64(hash, source.indices.size());
    for (const auto& triangle : source.indices)
        for (unsigned corner = 0; corner < 3; ++corner)
            hash_u64(hash, static_cast<std::uint64_t>(triangle[corner]));

    const auto& annotation = volume.mmu_segmentation_facets.get_data();
    hash_u64(hash, annotation.triangles_to_split.size());
    for (const auto& triangle : annotation.triangles_to_split) {
        hash_u64(hash, static_cast<std::uint64_t>(static_cast<std::int64_t>(triangle.triangle_idx)));
        hash_u64(hash, static_cast<std::uint64_t>(static_cast<std::int64_t>(triangle.bitstream_start_idx)));
    }
    hash_u64(hash, annotation.bitstream.size());
    for (const bool bit : annotation.bitstream) hash_byte(hash, bit ? 1 : 0);
    hash_u64(hash, annotation.used_states.size());
    for (const bool used : annotation.used_states) hash_byte(hash, used ? 1 : 0);

    static constexpr char digits[] = "0123456789abcdef";
    std::string suffix(16, '0');
    for (unsigned i = 0; i < suffix.size(); ++i)
        suffix[i] = digits[(hash >> ((suffix.size() - i - 1) * 4)) & 0xf];
    return std::to_string(volume_id) + ":" + suffix;
}

std::string paint_resource_key(const std::size_t volume_id, const ModelVolume& volume) {
    // TriangleMesh ownership is immutable through ModelVolume's const shared
    // mesh. FacetsAnnotation::touch gives each edit a new content timestamp,
    // including slot remaps; history restores bring back the prior timestamp.
    // Weak ownership avoids retaining deleted project meshes in this cache.
    struct CachedKey {
        std::weak_ptr<const TriangleMesh> mesh;
        std::uint64_t facets_timestamp;
        std::string key;
    };
    static std::map<std::size_t, CachedKey> cache;
    const auto& mesh = volume.get_mesh_shared_ptr();
    const auto timestamp = volume.mmu_segmentation_facets.timestamp();
    const auto found = cache.find(volume_id);
    if (found != cache.end() && found->second.facets_timestamp == timestamp &&
        found->second.mesh.lock() == mesh)
        return found->second.key;
    auto key = hash_paint_resource(volume_id, volume);
    cache.insert_or_assign(volume_id, CachedKey{mesh, timestamp, key});
    return key;
}

void append_paint_state(const indexed_triangle_set& facets,
                        const std::uint32_t state_id,
                        std::vector<float>& positions,
                        std::vector<std::uint32_t>& indices,
                        json& draw_groups) {
    if (facets.indices.empty()) return;
    if (facets.indices.size() > std::numeric_limits<std::size_t>::max() / 3)
        throw Slic3r::RuntimeError("paint facet index count overflow");

    const std::size_t base_vertex = positions.size() / 3;
    const std::size_t max_vertex_index = std::numeric_limits<std::uint32_t>::max();
    if (base_vertex > max_vertex_index || facets.vertices.size() > max_vertex_index - base_vertex)
        throw Slic3r::RuntimeError("paint geometry exceeds 32-bit index range");
    if (facets.vertices.size() > (std::numeric_limits<std::size_t>::max() - positions.size()) / 3 ||
        facets.indices.size() > (std::numeric_limits<std::size_t>::max() - indices.size()) / 3)
        throw Slic3r::RuntimeError("paint geometry buffer size overflow");
    const std::size_t start_index = indices.size();

    positions.reserve(positions.size() + facets.vertices.size() * 3);
    for (const auto& vertex : facets.vertices) {
        positions.push_back(vertex.x());
        positions.push_back(vertex.y());
        positions.push_back(vertex.z());
    }
    indices.reserve(indices.size() + facets.indices.size() * 3);
    for (const auto& triangle : facets.indices) {
        for (unsigned corner = 0; corner < 3; ++corner) {
            const std::size_t local_index = static_cast<std::size_t>(triangle[corner]);
            if (local_index >= facets.vertices.size())
                throw Slic3r::RuntimeError("paint facet contains an invalid vertex index");
            indices.push_back(static_cast<std::uint32_t>(base_vertex + local_index));
        }
    }
    draw_groups.push_back(json{{"state_id", state_id}, {"start_index", start_index},
                               {"index_count", facets.indices.size() * 3}});
}

json parse_known_paint_keys(const json& value) {
    if (!value.is_array()) return nullptr;
    json keys = json::array();
    for (const auto& key : value) {
        if (!key.is_string()) return nullptr;
        keys.push_back(key.get<std::string>());
    }
    return keys;
}

ModelGeometryReply model_mesh_json(const std::set<std::size_t>* object_ids = nullptr,
                                  const std::set<std::size_t>& known_volume_ids = {},
                                  const std::set<std::string>& known_paint_keys = {}) {
    json objects = json::array();
    json geometries = json::array();
    json paint_geometries = json::array();
    ModelGeometryReply reply;
    auto& model = state().model;
    for (size_t oi = 0; oi < model.objects.size(); ++oi) {
        const auto& object = model.objects[oi];
        if (object_ids != nullptr && object_ids->find(object->id().id) == object_ids->end()) continue;
        if (object->instances.empty()) continue;
        // LOCAL (volume-transformed, instance-untouched) vertices: the
        // instance transform is reported separately and applied by Three.
        for (size_t vi = 0; vi < object->volumes.size(); ++vi) {
            const auto& volume_object = object->volumes[vi];
            const auto& its = volume_object->mesh().its;
            if (!known_volume_ids.count(volume_object->id().id)) {
                MallocBuffer vbuf;
                MallocBuffer ibuf;
                for (const auto& vertex : its.vertices) {
                    vbuf.appendF32(vertex.x());
                    vbuf.appendF32(vertex.y());
                    vbuf.appendF32(vertex.z());
                }
                for (const auto& triangle : its.indices) {
                    ibuf.appendU32(static_cast<std::uint32_t>(triangle[0]));
                    ibuf.appendU32(static_cast<std::uint32_t>(triangle[1]));
                    ibuf.appendU32(static_cast<std::uint32_t>(triangle[2]));
                }
                const std::uintptr_t vptr = reinterpret_cast<std::uintptr_t>(vbuf.data);
                const std::uintptr_t iptr = reinterpret_cast<std::uintptr_t>(ibuf.data);
                geometries.push_back(json{{"volume_id", volume_object->id().id},
                    {"vertex_ptr", vptr}, {"vertex_count", its.vertices.size()},
                    {"index_ptr", iptr}, {"index_count", its.indices.size() * 3}});
                reply.buffers.push_back(std::move(vbuf));
                reply.buffers.push_back(std::move(ibuf));
            }

            std::optional<std::string> paint_key;
            const auto& paint_annotation = volume_object->mmu_segmentation_facets;
            if (!paint_annotation.empty()) {
                const std::string candidate_key = paint_resource_key(volume_object->id().id, *volume_object);
                if (known_paint_keys.count(candidate_key)) {
                    paint_key = candidate_key;
                } else {
                    std::vector<indexed_triangle_set> facets_per_state;
                    ++paint_facet_decode_count;
                    paint_annotation.get_facets(*volume_object, facets_per_state);
                    const bool is_painted = std::any_of(
                        facets_per_state.begin() + std::min<std::size_t>(1, facets_per_state.size()),
                        facets_per_state.end(),
                        [](const indexed_triangle_set& facets) { return !facets.indices.empty(); });
                    if (is_painted) {
                        paint_key = candidate_key;
                        std::vector<float> paint_positions;
                        std::vector<std::uint32_t> paint_indices;
                        json draw_groups = json::array();
                        for (std::size_t state_id = 0; state_id < facets_per_state.size(); ++state_id)
                            append_paint_state(facets_per_state[state_id], static_cast<std::uint32_t>(state_id),
                                               paint_positions, paint_indices, draw_groups);
                        if (paint_positions.empty() || paint_indices.empty() || draw_groups.empty())
                            throw Slic3r::RuntimeError("painted model volume produced empty facet geometry");

                        MallocBuffer vertex_buffer;
                        MallocBuffer index_buffer;
                        vertex_buffer.append(paint_positions.data(), paint_positions.size() * sizeof(float));
                        index_buffer.append(paint_indices.data(), paint_indices.size() * sizeof(std::uint32_t));
                        const std::uintptr_t vertex_ptr = reinterpret_cast<std::uintptr_t>(vertex_buffer.data);
                        const std::uintptr_t index_ptr = reinterpret_cast<std::uintptr_t>(index_buffer.data);
                        paint_geometries.push_back(json{{"paint_key", *paint_key}, {"volume_id", volume_object->id().id},
                            {"vertex_ptr", vertex_ptr}, {"vertex_count", paint_positions.size() / 3},
                            {"index_ptr", index_ptr}, {"index_count", paint_indices.size()},
                            {"draw_groups", std::move(draw_groups)}});
                        reply.buffers.push_back(std::move(vertex_buffer));
                        reply.buffers.push_back(std::move(index_buffer));
                    }
                }
            }

            for (size_t ii = 0; ii < object->instances.size(); ++ii) {
                const auto& instance_object = object->instances[ii];
                const auto& instance = instance_object->get_transformation();
                const auto& volume = volume_object->get_transformation();
                json renderable{{"object_id", object->id().id},
                    {"volume_id", volume_object->id().id}, {"instance_id", instance_object->id().id},
                    {"object_idx", oi}, {"volume_idx", vi}, {"instance_idx", ii},
                    {"offset", {instance.get_offset().x(), instance.get_offset().y(), instance.get_offset().z()}},
                    {"instance_transform", transform_json(instance)},
                    {"volume_transform", transform_json(volume)},
                    {"paint_key", paint_key ? json(*paint_key) : json(nullptr)}};
                objects.push_back(std::move(renderable));
            }
        }
    }
    reply.value = json{{"ok", true}, {"renderables", std::move(objects)},
        {"geometries", std::move(geometries)}, {"paint_geometries", std::move(paint_geometries)}};
    return reply;
}
}

extern "C" {

static Model read_uploaded_geometry(const std::string& path, const char* ext) {
        DynamicPrintConfig dummy;
        LoadStrategy model_strategy = LoadStrategy::AddDefaultInstances;
        std::string lower_ext = ext ? ext : "";
        std::transform(lower_ext.begin(), lower_ext.end(), lower_ext.begin(),
                       [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        // Model::read_from_file delegates .3mf to load_bbs_3mf.  The BBS
        // importer deliberately does nothing unless LoadModel is present;
        // Add Model remains geometry-only, but it must still request model
        // resources explicitly.
        if (lower_ext == "3mf")
            model_strategy = model_strategy | LoadStrategy::LoadModel;
        const bool is_step_file = lower_ext == "step" || lower_ext == "stp";
        Model imported;
        if (is_step_file) {
            // STEP is intentionally routed through the upstream OCCT reader.
            // Keep these defaults in the bridge contract: source units are
            // resolved by OCCT, meshing uses millimetre linear deflection and
            // the upstream angular value, and compounds remain atomic.
            imported = Model::read_from_step(path, model_strategy, nullptr,
                                              nullptr, {}, 0.003, 0.5, false);
            // read_from_step can return an empty model after cancellation and
            // the mesher can otherwise leave an object with no valid volume.
            // Treat either result as a failed transaction before touching the
            // live scene, preserving append and failure atomicity.
            if (imported.objects.empty() || std::any_of(imported.objects.begin(), imported.objects.end(),
                    [](const ModelObject* object) {
                        return object->volumes.empty() || std::any_of(object->volumes.begin(), object->volumes.end(),
                            [](const ModelVolume* volume) { return volume->mesh().empty(); });
                    }))
                throw Slic3r::RuntimeError("Loading of a model file failed.");
        } else if (lower_ext == "3mf") {
            // Keep Add Model on the native BBS reader, but avoid
            // Model::read_from_file's silent fallback context.  The latter
            // takes a different importer path in threaded wasm and can spin
            // while resolving a BBS archive; this explicit geometry-only
            // invocation is the same seam used by project loads.
            ConfigSubstitutionContext substitutions{ForwardCompatibilitySubstitutionRule::Enable};
            std::vector<PlateData*> plate_data_storage;
            std::vector<Preset*> project_presets;
            bool is_bbl_3mf = false;
            bool is_orca_3mf = false;
            Semver file_version;
            if (!load_bbs_3mf(path.c_str(), &dummy, &substitutions, &imported,
                              &plate_data_storage, &project_presets, &is_bbl_3mf,
                              &is_orca_3mf, &file_version, nullptr, model_strategy,
                              nullptr, 0))
                throw Slic3r::RuntimeError("Loading of a model file failed.");
            imported.add_default_instances();
            release_PlateData_list(plate_data_storage);
            for (Preset* preset : project_presets) delete preset;
        } else {
            imported = Model::read_from_file(path, &dummy, nullptr,
                                              model_strategy);
        }
        return imported;
}

// Model bytes arrive in the WASM heap (JS: _malloc + HEAPU8 + _free).
// Stage them in the session temporary filesystem so format loaders can open a path.
EMSCRIPTEN_KEEPALIVE const char* orc_add_model(const char* data, int len, const char* ext, const char* filename) {
    try {
        if (!data || len <= 0) return error_json("no model bytes");
        const std::string path = "/tmp/" + sanitized_model_basename(filename, ext);
        std::FILE* f = std::fopen(path.c_str(), "wb");
        if (!f) return error_json("cannot open /tmp for model upload");
        std::fwrite(data, 1, size_t(len), f);
        std::fclose(f);

        Model imported = read_uploaded_geometry(path, ext);
        std::string lower_ext = ext ? ext : "";
        std::transform(lower_ext.begin(), lower_ext.end(), lower_ext.begin(),
            [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        // The wxWidgets GUI is not compiled into the WASM build, so replicate
        // the Plater's post-load steps for non-project files (Plater.cpp
        // _load_files: per object center_around_origin(false) + ensure_on_bed
        // before the objects enter the plate): center each object's mesh
        // around the origin and rest it on the bed (min Z = 0). Without this
        // a model keeps its raw STL coordinates and its bbox center lands
        // wherever the file's own origin is — off the viewport origin. Like
        // the GUI, project files (3MF/AMF) keep their stored positions and
        // are NOT re-centered. center_around_origin shifts the volumes;
        // ensure_on_bed carries the Z drop in the instance offset
        // (auto_drop), which orc_get_model_mesh reports and the renderer
        // applies as the group position.
        {
            const bool is_project_file = lower_ext == "3mf" || lower_ext == "amf";
            if (!is_project_file) {
                for (ModelObject* o : imported.objects) {
                    o->center_around_origin(false);
                    o->ensure_on_bed(false);
                }
            }
        }
        // Preserve the current scene: only after parsing and preparing the
        // complete incoming file succeeds do we copy its objects into the
        // live Model. Model::add_object clones the object and rebinds it to
        // the destination model, so the temporary can be destroyed safely.
        const auto* current_plate = find_plate(state().current_plate_id);
        const PlateBounds placement_bounds = selected_plate_bounds();
        const Vec3d placement_center = current_plate
            ? Vec3d(current_plate->origin.x() + (placement_bounds.min_x + placement_bounds.max_x) * 0.5,
                    current_plate->origin.y() + (placement_bounds.min_y + placement_bounds.max_y) * 0.5,
                    current_plate->origin.z())
            : Vec3d::Zero();
        std::map<std::size_t, Vec3d> added_instances;
        for (const ModelObject* o : imported.objects) {
            if (lower_ext == "3mf")
                {
                    ModelObject* added = append_model_object_geometry(state().model, *o);
                    for (ModelInstance* instance : added->instances) {
                        const auto offset = instance->get_offset();
                        instance->set_offset(Vec3d(placement_center.x(), placement_center.y(), offset.z()));
                        added_instances[instance->id().id] = Vec3d::Zero();
                    }
                }
            else
                {
                    ModelObject* added = state().model.add_object(*o);
                    for (ModelInstance* instance : added->instances) {
                        const auto offset = instance->get_offset();
                        instance->set_offset(Vec3d(placement_center.x(), placement_center.y(), offset.z()));
                        added_instances[instance->id().id] = Vec3d::Zero();
                    }
                }
        }
        rebuild_plate_membership(true);
        // A model mutation makes any existing Print/G-code result stale.
        // Drift at the pinned SHA: Model has no instance accessor — instances
        // live per-object (ModelObject::instances, Model.hpp:385; Model itself
        // only has the objects list, Model.hpp:1553-1560). Sum per object.
        size_t instance_count = 0;
        for (const ModelObject* o : state().model.objects)
            instance_count += o->instances.size();
        std::set<std::size_t> added_instance_ids;
        for (const auto& [instance_id, _] : added_instances) added_instance_ids.insert(instance_id);
        const auto mutation = plate_mutation_snapshot({}, {"model-import"},
                                                       reflow_instance_transforms(added_instances),
                                                       &added_instance_ids);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects",   state().model.objects.size()},
                             {"instances", instance_count}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        // Non-std throw (M4 probe caught one escaping a partial-install
        // init): never let a C++ exception cross the extern "C" seam.
        return error_json("unknown C++ exception");
    }
}


static double max_bed_dimension(const PlateBounds& bounds) {
    return std::max(bounds.max_x - bounds.min_x, bounds.max_y - bounds.min_y);
}

static TriangleMesh make_primitive(const std::string& type_str, double side) {
        TriangleMesh mesh;
        if (type_str == "Cube")
            mesh = TriangleMesh(its_make_cube(side, side, side));
        else if (type_str == "Cylinder")
            mesh = TriangleMesh(its_make_cylinder(0.5 * side, side));
        else if (type_str == "Sphere")
            mesh = TriangleMesh(its_make_sphere(0.5 * side, PI / 90));
        else if (type_str == "Cone")
            mesh = TriangleMesh(its_make_cone(0.5 * side, side));
        else if (type_str == "Disc")
            mesh = TriangleMesh(its_make_cylinder(0.5 * side, 0.2f));
        else if (type_str == "Torus")
            mesh = TriangleMesh(its_make_torus(0.5 * side, 0.125 * side, PI / 60, PI / 60));
        else
            throw Slic3r::RuntimeError("unsupported primitive type: " + type_str);
        return mesh;
}

// OrcaSlicer primitives are created in the engine and added to the model
// directly (ObjectList::load_shape_object → create_mesh → load_mesh_object),
// never through a file: no staging, no basename-derived names, no extension.
// Mirror that here: the mesh is built with the same libslic3r builders and
// the same step angles as Orca's create_mesh (GUI_ObjectList.cpp), and the
// object and its single part are named after the primitive label — the six
// shapes the scene menu's "Add Primitive" submenu offers. The GUI canvas
// helpers (nearest-empty-cell placement, cooling orientation, snapshot) are
// not compiled into the WASM build, so the shape lands at the current scene
// origin, resting on the bed — the same result the staged STL import used
// to produce.
EMSCRIPTEN_KEEPALIVE const char* orc_add_shape(const char* type, const char* name) {
    try {
        const auto* current_plate = find_plate(state().current_plate_id);
        const PlateBounds placement_bounds = selected_plate_bounds();
        const Vec3d placement_center = current_plate
            ? Vec3d(current_plate->origin.x() + (placement_bounds.min_x + placement_bounds.max_x) * 0.5,
                    current_plate->origin.y() + (placement_bounds.min_y + placement_bounds.max_y) * 0.5,
                    current_plate->origin.z())
            : Vec3d::Zero();
        const std::string type_str = type ? type : "";
        const std::string object_name = (name && *name) ? name : type_str;
        const double side = 0.1 * max_bed_dimension(placement_bounds);
        TriangleMesh mesh = make_primitive(type_str, side);
        const BoundingBoxf3 bb = mesh.bounding_box();

        ModelObject* new_object = state().model.add_object();
        new_object->name = object_name;
        new_object->add_instance(); // each object should have at least one instance
        ModelVolume* new_volume = new_object->add_volume(mesh);
        new_object->sort_volumes(true);
        new_volume->name = object_name;
        // The primitive has no per-object settings: default the extruder so
        // slicing assigns it without a provider (load_mesh_object does this
        // for the same reason).
        new_object->config.set_key_value("extruder", new ConfigOptionInt(1));
        new_object->invalidate_bounding_box();
        // load_mesh_object centers the freshly built 0..side mesh (its
        // add_volume already centered the volume mesh and re-offset the
        // volume; the object translate cancels that offset), then rests the
        // object on the bed. The empty-cell step is a canvas helper
        // (get_nearest_empty_cell at the build-volume center) — the shared
        // renderer's scene origin plays the same role here.
        new_object->translate(-bb.center());
        new_object->instances[0]->set_offset(Slic3r::Vec3d(placement_center.x(), placement_center.y(),
                                                            -new_object->origin_translation.z()));
        new_object->ensure_on_bed();
        // A model mutation makes any existing Print/G-code result stale.
        size_t instance_count = 0;
        for (const ModelObject* o : state().model.objects)
            instance_count += o->instances.size();
        rebuild_plate_membership(true);
        const std::set<std::size_t> added_instances{new_object->instances[0]->id().id};
        const auto mutation = plate_mutation_snapshot({}, {"model-import"},
            reflow_instance_transforms({{new_object->instances[0]->id().id, Vec3d::Zero()}}), &added_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects",   state().model.objects.size()},
                             {"instances", instance_count}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        // Non-std throw (M4 probe caught one escaping a partial-install
        // init): never let a C++ exception cross the extern "C" seam.
        return error_json("unknown C++ exception");
    }
}

// Add one part to an existing object; prepare all geometry before mutation.
EMSCRIPTEN_KEEPALIVE const char* orc_add_volume(const char* request_json, const char* data, int len) {
    try {
        const json request = json::parse(request_json ? request_json : "");
        const auto object_id = to_object_id(request.at("objectId").get<double>());
        const auto instance_id = to_object_id(request.at("instanceId").get<double>());
        const auto type = volume_type_from_string(request.at("volumeType").get<std::string>());
        if (!object_id || !instance_id || !type) return error_json("invalid add-volume target");
        ModelObject* object = find_object_by_id(*object_id);
        if (!object) return error_json("object not found");
        auto instance_it = std::find_if(object->instances.begin(), object->instances.end(),
            [&](const ModelInstance* instance) { return instance->id().id == *instance_id; });
        if (instance_it == object->instances.end()) return error_json("instance not found in object");
        const auto instance_index = std::distance(object->instances.begin(), instance_it);
        const ModelInstance* instance = *instance_it;
        const bool primitive = request.contains("shape");
        TriangleMesh mesh;
        Vec3d source_mesh_offset = Vec3d::Zero();
        std::string name;
        std::string upload_path;
        if (primitive) {
            const auto bounds = selected_plate_bounds();
            mesh = make_primitive(request.at("shape").get<std::string>(),
                0.1 * max_bed_dimension(bounds));
            name = "Generic-" + request.at("shape").get<std::string>();
        } else {
            if (!data || len <= 0) return error_json("no model bytes");
            const auto ext = request.at("ext").get<std::string>();
            name = request.at("name").get<std::string>();
            upload_path = "/tmp/part-" + sanitized_model_basename(name.c_str(), ext.c_str());
            struct UploadCleanup {
                std::string path;
                ~UploadCleanup() { std::remove(path.c_str()); }
            } cleanup{upload_path};
            std::FILE* file = std::fopen(upload_path.c_str(), "wb");
            if (!file) return error_json("cannot open /tmp for part upload");
            const auto written = std::fwrite(data, 1, size_t(len), file);
            std::fclose(file);
            if (written != size_t(len)) return error_json("incomplete part upload");
            Model imported = read_uploaded_geometry(upload_path, ext.c_str());
            for (auto* incoming : imported.objects) {
                if (object->origin_translation != Vec3d::Zero()) {
                    incoming->center_around_origin();
                    const Vec3d delta = object->origin_translation - incoming->origin_translation;
                    for (auto* volume : incoming->volumes) volume->translate(delta);
                }
            }
            imported.add_default_instances();
            if (imported.objects.size() == 1 && imported.objects.front()->volumes.size() == 1)
                source_mesh_offset = imported.objects.front()->volumes.front()->source.mesh_offset;
            mesh = imported.mesh();
        }
        if (mesh.empty()) return error_json("empty part mesh");
        const BoundingBoxf3 instance_bb = object->instance_bounding_box(instance_index);
        std::set<std::size_t> affected_instances;
        append_instance_ids(*object, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        ModelVolume* volume = object->add_volume(std::move(mesh), *type);
        volume->name = name;
        const int extruder = *type == ModelVolumeType::MODEL_PART && object->config.has("extruder")
            ? object->config.opt_int("extruder") : 0;
        volume->config.set_key_value("extruder", new ConfigOptionInt(extruder));
        if (primitive) {
            const Transform3d inverse = instance->get_transformation().get_matrix_no_offset().inverse();
            volume->set_transformation(inverse);
            const Vec3d offset = Vec3d(instance_bb.max.x(), instance_bb.min.y(), instance_bb.min.z())
                + 0.5 * volume->mesh().bounding_box().size() - instance->get_offset();
            volume->set_offset(inverse * offset);
            volume->source.is_from_builtin_objects = true;
        } else {
            volume->source.input_file = upload_path;
            volume->source.mesh_offset = source_mesh_offset;
            volume->set_offset(source_mesh_offset - object->volumes.front()->source.mesh_offset);
        }
        object->sort_volumes(true);
        object->invalidate_bounding_box();
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
            json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true}, {"volumeId", volume->id().id}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Explicit scene reset for the renderer's Clear Scene action. Resetting the
// model rather than merely hiding meshes guarantees that the next slice and
// export operate on an empty plate.
EMSCRIPTEN_KEEPALIVE const char* orc_clear_model() {
    try {
        const auto affected_before = member_plate_ids();
        state().mesh_capture_cache.clear();
        state().mutable_object_capture_cache.clear();
        state().painting.reset();
        Neo::Bridge::replace_model_preserving_project(state().model, Model{});
        reset_plate_session_state();
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-clear"});
        return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Delete whole objects by their stable ObjectIDs (spec §9.2). The renderer
// selection and object list use IDs, not positional indices — a structural
// mutation elsewhere cannot silently shift the target. All IDs are validated
// before any mutation so a bad request leaves the scene intact.
EMSCRIPTEN_KEEPALIVE const char* orc_delete_objects(const char* object_ids_json) {
    try {
        const json j = json::parse(object_ids_json ? object_ids_json : "");
        const auto ids = parse_positive_id_array(j);
        if (!ids) return error_json("no object ids");
        // Validate every ID resolves, so a malformed request does not partially delete.
        for (const std::size_t id : *ids)
            if (find_object_by_id(id) == nullptr)
                return error_json("object not found");
        std::set<std::size_t> affected_instances;
        for (const std::size_t id : *ids) {
            const auto* object = find_object_by_id(id);
            for (const auto* instance : object->instances) affected_instances.insert(instance->id().id);
        }
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        for (const std::size_t id : *ids)
            state().model.delete_object(ObjectID(id));
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-delete"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects", state().model.objects.size()},
                             {"deleted", ids->size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        // Non-std throw (M4 probe caught one escaping a partial-install
        // init): never let a C++ exception cross the extern "C" seam.
        return error_json("unknown C++ exception");
    }
}

// Delete specific parts (volumes) by their stable ObjectIDs. Enforces the
// upstream last-solid-part guard: a volume that is the only MODEL_PART of its
// object cannot be deleted. All IDs are resolved and guarded before any
// mutation, so a bad request leaves the scene intact.
EMSCRIPTEN_KEEPALIVE const char* orc_delete_volumes(const char* volume_ids_json) {
    try {
        const json j = json::parse(volume_ids_json ? volume_ids_json : "");
        const auto ids = parse_positive_id_array(j);
        if (!ids) return error_json("no volume ids");
        std::vector<std::pair<ModelObject*, ModelVolume*>> targets;
        for (const std::size_t id : *ids) {
            ModelVolume* vol = find_volume_by_id(id);
            if (vol == nullptr) return error_json("volume not found");
            if (vol->is_the_only_one_part())
                return error_json("deleting the last solid part is not allowed");
            targets.emplace_back(vol->get_object(), vol);
        }
        std::set<std::size_t> affected_instances;
        for (const auto& [object, _] : targets)
            for (const auto* instance : object->instances) affected_instances.insert(instance->id().id);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        // delete_volume(idx) shifts the object's own volume indices, so group
        // by object and remove in descending index order within each object.
        std::map<ModelObject*, std::vector<std::size_t>> by_object;
        for (const auto& [obj, vol] : targets) {
            for (std::size_t vi = 0; vi < obj->volumes.size(); ++vi)
                if (obj->volumes[vi] == vol) { by_object[obj].push_back(vi); break; }
        }
        for (auto& [obj, indexes] : by_object) {
            std::sort(indexes.rbegin(), indexes.rend());
            for (const std::size_t idx : indexes)
                obj->delete_volume(idx);
            obj->config.touch();
        }
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-delete"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects", state().model.objects.size()},
                             {"deleted", ids->size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Clone whole objects by stable ObjectIDs. libslic3r's add_object(const
// ModelObject&) performs ModelObject::new_clone, assigning fresh recursive IDs
// to the clone. The new stable IDs are returned so the renderer can restore
// selection to the cloned objects (spec §9.2).
EMSCRIPTEN_KEEPALIVE const char* orc_clone_objects(const char* object_ids_json) {
    try {
        const json j = json::parse(object_ids_json ? object_ids_json : "");
        const auto ids = parse_positive_id_array(j);
        if (!ids) return error_json("no object ids");
        std::vector<std::size_t> new_object_ids;
        std::set<std::size_t> affected_instances;
        for (const std::size_t id : *ids) {
            const ModelObject* object = find_object_by_id(id);
            if (object == nullptr) return error_json("object not found");
            append_instance_ids(*object, affected_instances);
        }
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        for (const std::size_t id : *ids) {
            ModelObject* obj = find_object_by_id(id);
            if (obj == nullptr) return error_json("object not found");
            ModelObject* clone = state().model.add_object(*obj);
            new_object_ids.push_back(clone->id().id);
            append_instance_ids(*clone, affected_instances);
        }
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"newObjectIds", new_object_ids},
                             {"objects", state().model.objects.size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Reorder the plate/list by a stable ObjectID and a DESTINATION INDEX. The
// object with `from_obj_id` is moved so it sits at `to_index` (0-based) in the
// final list; `to_index == object_count` (or anything >= count) appends it at
// the end. Returns the current structure for a single refresh round-trip.
EMSCRIPTEN_KEEPALIVE const char* orc_reorder_objects(double from_obj_id, double to_index) {
    try {
        const auto from_id = to_object_id(from_obj_id);
        if (!from_id) return error_json("object id must be a positive integer");
        if (to_index < 0) return error_json("target index must be >= 0");
        auto& objs = state().model.objects;
        const std::size_t count = objs.size();
        std::size_t from_idx = count;
        for (std::size_t i = 0; i < count; ++i)
            if (objs[i]->id().id == *from_id) { from_idx = i; break; }
        if (from_idx == count) return error_json("object not found");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*objs[from_idx], affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        const std::size_t dest = static_cast<std::size_t>(to_index);
        // Destination final index; to_index == count (or beyond) appends last.
        const std::size_t target = dest >= count ? count - 1 : dest;
        if (from_idx != target) {
            ModelObject* from_obj = objs[from_idx];
            objs.erase(objs.begin() + static_cast<std::ptrdiff_t>(from_idx));
            objs.insert(objs.begin() + static_cast<std::ptrdiff_t>(target), from_obj);
        }
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects", model_structure_json()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Reorder parts within an object by a stable volume ID and a DESTINATION INDEX.
// `to_index == volume_count` (or beyond) appends the part at the end; otherwise
// it is moved so it sits at `to_index` in the final list.
EMSCRIPTEN_KEEPALIVE const char* orc_reorder_volumes(double object_id, double from_volume_id, double to_index) {
    try {
        const auto obj_id = to_object_id(object_id);
        const auto from_id = to_object_id(from_volume_id);
        if (!obj_id || !from_id) return error_json("id must be a positive integer");
        if (to_index < 0) return error_json("target index must be >= 0");
        ModelObject* obj = find_object_by_id(*obj_id);
        if (obj == nullptr) return error_json("object not found");
        auto& vols = obj->volumes;
        const std::size_t count = vols.size();
        std::size_t from_idx = count;
        for (std::size_t i = 0; i < count; ++i)
            if (vols[i]->id().id == *from_id) { from_idx = i; break; }
        if (from_idx == count) return error_json("volume not found");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        const std::size_t dest = static_cast<std::size_t>(to_index);
        const std::size_t target = dest >= count ? count - 1 : dest;
        if (from_idx != target) {
            ModelVolume* from_vol = vols[from_idx];
            vols.erase(vols.begin() + static_cast<std::ptrdiff_t>(from_idx));
            vols.insert(vols.begin() + static_cast<std::ptrdiff_t>(target), from_vol);
            obj->config.touch();
        }
        obj->invalidate_bounding_box();
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objects", model_structure_json()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Split a volume into its disconnected parts (upstream ModelVolume::split).
// libslic3r assigns a NEW unique ID to the original volume and creates new
// volume(s) for the remaining shells, so the caller's volumeId is now stale.
// Return the freshly generated volume IDs plus the current structure so the
// renderer can clear stale selection and re-read (spec §8 mutation flow).
EMSCRIPTEN_KEEPALIVE const char* orc_split_volume_to_parts(double volume_id, double max_extruders, double remap_paint) {
    try {
        const auto id = to_object_id(volume_id);
        if (!id) return error_json("volume id must be a positive integer");
        ModelVolume* vol = find_volume_by_id(*id);
        if (vol == nullptr) return error_json("volume not found");
        if (!vol->is_splittable()) return error_json("volume is not splittable");

        ModelObject* obj = vol->get_object();
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        // Capture the object's current volume IDs so the generated part IDs can
        // be computed after the split (the original is re-IDed, so it is "new").
        std::vector<std::size_t> before_ids;
        for (const ModelVolume* v : obj->volumes)
            before_ids.push_back(v->id().id);

        const unsigned int max_ext = max_extruders > 0.0
            ? static_cast<unsigned int>(max_extruders) : 1u;
        const std::size_t parts = vol->split(max_ext, remap_paint != 0.0);
        obj->config.touch();

        std::vector<std::size_t> new_volume_ids;
        for (const ModelVolume* v : obj->volumes)
            if (std::find(before_ids.begin(), before_ids.end(), v->id().id) == before_ids.end())
                new_volume_ids.push_back(v->id().id);

        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"parts", parts},
                             {"newVolumeIds", new_volume_ids},
                             {"objects", model_structure_json()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Inspect an isolated clone: native split creates objects and can change the
// source's metadata, so this must never run against the live project.
EMSCRIPTEN_KEEPALIVE const char* orc_preview_split_object(double object_id) {
    try {
        if (state().active_history_transaction)
            return error_json("finish the active history transaction before previewing a split");
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        const ModelObject* source = find_object_by_id(*id);
        if (!source) return error_json("object not found");
        if (source->volumes.size() <= 1 && (source->volumes.empty() || !source->volumes[0]->is_splittable()))
            return error_json("object is not splittable");
        if (source->instances.empty()) return error_json("object has no instances");
        Model preview;
        ModelObject* copy = preview.add_object(*source);
        ModelObjectPtrs outputs;
        copy->split(&outputs, /*remap_paint=*/false);
        if (outputs.size() < 2) return error_json("object is not splittable");
        bool floating = false;
        for (const ModelObject* object : outputs)
            for (std::size_t i = 0; i < object->instances.size(); ++i)
                floating = floating || object->get_instance_min_z(i) >= SINKING_MIN_Z_THRESHOLD;
        return dup_json(json{{"ok", true}, {"autoDrop", source->auto_drop}, {"floating", floating},
                             {"revision", state().history_revision}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Apply only against the revision that was previewed. A preserved split turns
// Auto Drop off for its outputs; otherwise enabled outputs settle separately.
EMSCRIPTEN_KEEPALIVE const char* orc_split_object_to_objects(double object_id, double disable_auto_drop, double expected_revision) {
    try {
        constexpr double max_safe_integer = 9007199254740991.0;
        if (!std::isfinite(expected_revision) || expected_revision < 0 || expected_revision > max_safe_integer ||
            std::floor(expected_revision) != expected_revision || expected_revision != double(state().history_revision))
            return error_json("split preview is stale");
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        const bool splittable = obj->volumes.size() > 1
            || (obj->volumes.size() == 1 && obj->volumes[0]->is_splittable());
        if (!splittable) return error_json("object is not splittable");

        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        Model split_model;
        ModelObject* source_copy = split_model.add_object(*obj);
        ModelObjectPtrs prepared_objects;
        source_copy->split(&prepared_objects, /*remap_paint=*/false);
        if (prepared_objects.size() < 2) return error_json("object is not splittable");
        // Since Orca 2.5 this belongs to the object rather than its copied
        // instances. Native split constructs fresh objects with the default.
        ModelObjectPtrs new_objects;
        for (ModelObject* split_object : prepared_objects) {
            split_object->auto_drop = obj->auto_drop && disable_auto_drop == 0.0;
            if (split_object->auto_drop && !split_object->instances.empty())
                split_object->ensure_on_bed();
            new_objects.push_back(state().model.add_object(*split_object));
        }
        // Remove the source; the split objects now own the geometry.
        state().model.delete_object(ObjectID(*id));

        std::vector<std::size_t> new_object_ids;
        for (const ModelObject* o : new_objects)
        {
            new_object_ids.push_back(o->id().id);
            append_instance_ids(*o, affected_instances);
        }

        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"newObjectIds", new_object_ids},
                             {"objects", state().model.objects.size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Match ObjectList::merge(true)'s instance path: split copies first, then
// consume only those single-instance objects. Publication/history remain one
// operation; no temporary object is exposed to the renderer.
EMSCRIPTEN_KEEPALIVE const char* orc_merge_objects_to_multipart(const char* targets_json, const char* name_cstr) {
    try {
        const json targets = json::parse(targets_json ? targets_json : "");
        if (!targets.is_array() || targets.empty()) return error_json("no assembly targets");
        std::map<ModelObject*, std::set<std::size_t>> selected;
        std::set<std::size_t> affected_instances;
        // Resolve every object and instance before creating any temporary copy.
        for (const auto& target : targets) {
            if (!target.is_object() || target.size() != 2 || !target.contains("objectId") ||
                !target.contains("instanceIds") || !target["objectId"].is_number())
                return error_json("invalid assembly target");
            const auto id = to_object_id(target["objectId"].get<double>());
            if (!id) return error_json("invalid assembly object id");
            ModelObject* object = find_object_by_id(*id);
            if (!object) return error_json("object not found");
            if (selected.count(object)) return error_json("duplicate assembly object");
            if (object->is_cut()) return error_json("cut objects cannot be assembled");
            if (object->instances.empty() || object->volumes.empty())
                return error_json("assembly source must have volumes and instances");
            const auto ids = parse_positive_id_array(target["instanceIds"]);
            if (!ids || ids->size() != target["instanceIds"].size())
                return error_json("invalid or duplicate assembly instance ids");
            auto& indices = selected[object];
            for (const auto instance_id : *ids) {
                const auto found = std::find_if(object->instances.begin(), object->instances.end(),
                    [instance_id](const ModelInstance* instance) { return instance->id().id == instance_id; });
                if (found == object->instances.end()) return error_json("instance not found in object");
                indices.insert(std::distance(object->instances.begin(), found));
                affected_instances.insert(instance_id);
            }
        }
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        auto& model = state().model;
        const std::size_t original_count = model.objects.size();
        std::vector<ModelObject*> sources;
        auto split_all = [&](ModelObject* source) {
            // Keep instance zero on its object; append the other single-instance
            // clones in native order, with fresh recursive IDs.
            for (std::size_t i = source->instances.size(); i-- > 1;) {
                ModelObject* copy = model.add_object(*source);
                for (std::size_t j = copy->instances.size(); j-- > 0;)
                    if (j != i) copy->delete_instance(j);
                source->delete_instance(i);
            }
        };
        // Orca's original single/all-selected objects precede the appended
        // splits. This order also defines first-explicit-setting precedence.
        for (std::size_t i = 0; i < original_count; ++i) {
            ModelObject* source = model.objects[i];
            const auto found = selected.find(source);
            if (found == selected.end()) continue;
            const auto& indices = found->second;
            if (indices.size() == source->instances.size()) {
                split_all(source);
                sources.push_back(source);
            } else {
                ModelObject* copy = model.add_object(*source);
                for (std::size_t j = copy->instances.size(); j-- > 0;)
                    if (!indices.count(j)) copy->delete_instance(j);
                for (auto index = indices.rbegin(); index != indices.rend(); ++index)
                    source->delete_instance(*index);
                source->config.touch();
                split_all(copy);
            }
        }
        for (std::size_t i = original_count; i < model.objects.size(); ++i) {
            sources.push_back(model.objects[i]);
            append_instance_ids(*model.objects[i], affected_instances);
        }
        ModelObject* result = model.add_object();
        result->name = name_cstr && *name_cstr ? name_cstr : "Assembly";
        result->add_instance();
        for (const ModelObject* source : sources) {
            const Transform3d matrix = source->instances.front()->get_matrix();
            for (const ModelVolume* volume : source->volumes) {
                // Full native copy retains every annotation channel, texture,
                // material reference, type and Part configuration. Each split
                // object already owns fresh recursive IDs.
                ModelVolume* part = result->add_volume(*volume);
                part->set_transformation(matrix * part->get_matrix());
                if (!part->config.option("extruder"))
                    if (const ConfigOption* extruder = source->config.option("extruder"))
                        part->config.set_key_value("extruder", new ConfigOptionInt(extruder->getInt()));
            }
            result->sort_volumes(true);
            for (const std::string& key : source->config.keys())
                if (!result->config.has(key))
                    result->config.set_key_value(key, source->config.option(key)->clone());
            // Preserve Orca's single-Part object assignment rule, including its
            // precedence over an explicit Part assignment.
            if (source->volumes.size() == 1)
                if (const ConfigOption* extruder = source->config.option("extruder"))
                    result->volumes.back()->config.set_key_value("extruder", extruder->clone());
            if (!source->instances.front()->printable) {
                result->printable = false;
                result->instances.front()->printable = false;
            }
            if (!source->auto_drop) result->auto_drop = false;
            for (const auto& range : source->layer_config_ranges)
                result->layer_config_ranges.emplace(range);
            for (auto point : source->brim_points) {
                point.set_transform(matrix);
                result->brim_points.push_back(point);
            }
        }
        // Match Orca's common bed correction, local recentering and assembly
        // matrix initialization. The per-source variable-height profile is not
        // copied by ObjectList::merge(true).
        result->ensure_on_bed();
        result->center_around_origin();
        result->translate_instances(-result->origin_translation);
        result->origin_translation = Vec3d::Zero();
        const auto transformation = result->instances.front()->get_transformation();
        result->instances.front()->set_assemble_transformation(transformation);
        const Transform3d inverse = transformation.get_matrix().inverse();
        for (auto& point : result->brim_points) point.set_transform(inverse);
        append_instance_ids(*result, affected_instances);
        for (ModelObject* source : sources) model.delete_object(source);

        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objectId", result->id().id},
                             {"objects", model.objects.size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Separate selected instances into individual objects (upstream
// ObjectList::instances_to_separated_objects for the selected instances). Each
// selected instance becomes a new object carrying a copy of the source volumes
// and a single copied instance (preserving the instance transform). The selected
// instances are then removed from the source object.
EMSCRIPTEN_KEEPALIVE const char* orc_instances_to_separate_objects(double object_id, const char* instance_ids_json) {
    try {
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        const auto ids = parse_positive_id_array(json::parse(instance_ids_json ? instance_ids_json : ""));
        if (!ids || ids->empty()) return error_json("no instance ids");

        // Validate every instance ID resolves before mutating.
        std::vector<std::size_t> to_remove;
        to_remove.reserve(ids->size());
        for (const std::size_t iid : *ids) {
            bool found = false;
            for (std::size_t i = 0; i < obj->instances.size(); ++i)
                if (obj->instances[i]->id().id == iid) { to_remove.push_back(i); found = true; break; }
            if (!found) return error_json("instance not found");
        }
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);

        std::vector<std::size_t> new_object_ids;
        for (const std::size_t source_index : to_remove) {
            // Match Orca: clone with fresh recursive IDs, then retain one instance.
            ModelObject* clone = state().model.add_object(*obj);
            for (std::size_t i = clone->instances.size(); i-- > 0;)
                if (i != source_index) clone->delete_instance(i);
            new_object_ids.push_back(clone->id().id);
            append_instance_ids(*clone, affected_instances);
        }

        // Remove the selected instances from the source (descending index).
        std::sort(to_remove.rbegin(), to_remove.rend());
        for (const std::size_t i : to_remove)
            obj->delete_instance(i);
        obj->config.touch();

        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"newObjectIds", new_object_ids},
                             {"objects", state().model.objects.size()}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Match Plater::increase_instances: offset the copy diagonally in world XY.
EMSCRIPTEN_KEEPALIVE const char* orc_add_instance(double object_id) {
    try {
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        const double step = 0.05 * max_bed_dimension(selected_plate_bounds());
        const ModelInstance* source = obj->instances.empty() ? nullptr : obj->instances.back();
        ModelInstance* inst = obj->add_instance();
        if (source != nullptr)
            inst->set_transformation(source->get_transformation());
        inst->set_offset(inst->get_offset() + Vec3d(step, step, 0.));
        obj->config.touch();
        append_instance_ids(*obj, affected_instances);
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true},
                             {"objectId", obj->id().id},
                             {"instanceId", inst->id().id}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Remove a specific instance from an object by stable ID. The last remaining
// instance cannot be removed (an object must keep at least one instance).
EMSCRIPTEN_KEEPALIVE const char* orc_remove_instance(double object_id, double instance_id) {
    try {
        const auto id = to_object_id(object_id);
        const auto iid = to_object_id(instance_id);
        if (!id || !iid) return error_json("id must be a positive integer");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        if (obj->instances.size() <= 1) return error_json("cannot remove the last instance");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        for (std::size_t i = 0; i < obj->instances.size(); ++i) {
            if (obj->instances[i]->id().id == *iid) {
                obj->delete_instance(i);
                obj->config.touch();
                rebuild_plate_membership(true);
                const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                               json::array(), &affected_instances);
                return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
            }
        }
        return error_json("instance not found");
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}


// ---- model triangle meshes + GUI transform synchronization ----

static json transform_json(const Slic3r::Geometry::Transformation& t) {
    const auto offset = t.get_offset();
    const auto rotation = t.get_rotation();
    const auto scale = t.get_scaling_factor();
    const auto mirror = t.get_mirror();
    const Slic3r::Matrix4d m = t.get_matrix().matrix();
    json j = {{"offset", {offset.x(), offset.y(), offset.z()}},
            {"rotation", {rotation.x(), rotation.y(), rotation.z()}},
            {"scale", {scale.x(), scale.y(), scale.z()}},
            {"mirror", {mirror.x(), mirror.y(), mirror.z()}}};
    // Emit the full affine matrix (column-major, three.js layout) so a
    // sheared transform survives a JS-side load/reload round-trip. The TRS
    // fields remain for clean transforms and the gizmo/panel display.
    j["matrix"] = {m(0,0), m(1,0), m(2,0), m(3,0),
                   m(0,1), m(1,1), m(2,1), m(3,1),
                   m(0,2), m(1,2), m(2,2), m(3,2),
                   m(0,3), m(1,3), m(2,3), m(3,3)};
    return j;
}

static Slic3r::Vec3d transform_vec3(const json& transform, const char* key) {
    const auto& v = transform.at(key);
    if (!v.is_array() || v.size() != 3)
        throw std::runtime_error(std::string("transform.") + key + " must be a 3-vector");
    return Slic3r::Vec3d(v[0].get<double>(), v[1].get<double>(), v[2].get<double>());
}

static void set_transform(Slic3r::Geometry::Transformation& target, const json& transform) {
    // A full matrix is authoritative — it can carry shear that T·R·S cannot.
    // set_matrix stores the matrix verbatim; get_rotation/get_scaling_factor
    // below decompose it for display, and the slicer consumes get_matrix().
    if (transform.contains("matrix") && transform["matrix"].is_array()) {
        const auto& a = transform["matrix"];
        if (a.size() != 16)
            throw std::runtime_error("transform.matrix must be 16 numbers");
        Slic3r::Matrix4d m;
        for (int col = 0; col < 4; ++col)
            for (int row = 0; row < 4; ++row)
                m(row, col) = a[col * 4 + row].get<double>();
        target.set_matrix(Slic3r::Transform3d(m));
        return;
    }
    target.set_offset(transform_vec3(transform, "offset"));
    target.set_rotation(transform_vec3(transform, "rotation"));
    target.set_scaling_factor(transform_vec3(transform, "scale"));
    target.set_mirror(transform_vec3(transform, "mirror"));
}

// Translation changes plate membership, which is handled by the plate
// mutation snapshot. The Prime Tower estimate also depends on the object's
// shape, so invalidate a same-plate projection only when the affine linear
// part changes (rotation, scale, mirror, or shear).
static bool transform_geometry_changed(const Slic3r::Geometry::Transformation& before,
                                       const Slic3r::Geometry::Transformation& after)
{
    const auto before_matrix = before.get_matrix().matrix();
    const auto after_matrix = after.get_matrix().matrix();
    for (int column = 0; column < 3; ++column)
        for (int row = 0; row < 3; ++row)
            if (before_matrix(row, column) != after_matrix(row, column)) return true;
    // XY translation is invariant for the plate-local tower dimensions and
    // footprint offsets. Z translation is not: the model height used by the
    // estimate can change, so keep it in the invalidation proof.
    return before_matrix(2, 3) != after_matrix(2, 3);
}

EMSCRIPTEN_KEEPALIVE const char* orc_set_instance_offset(int object_idx, int instance_idx, double x, double y, double z) {
    try {
        auto& model = state().model;
        if (object_idx < 0 || object_idx >= static_cast<int>(model.objects.size()))
            return error_json("object index out of range");
        auto& obj = model.objects[static_cast<size_t>(object_idx)];
        if (instance_idx < 0 || instance_idx >= static_cast<int>(obj->instances.size()))
            return error_json("instance index out of range");
        // Drift surface: ModelInstance::set_offset(Vec3d) — confirm at SHA.
        auto* instance = obj->instances[static_cast<size_t>(instance_idx)];
        const auto previous = instance->get_offset();
        const auto affected_before = member_plate_ids_for_instances({instance->id().id});
        instance->set_offset(Slic3r::Vec3d(x, y, z));
        if (previous != instance->get_offset()) obj->config.touch();
        if (previous.z() != instance->get_offset().z())
            Neo::Bridge::PrimeTower::invalidate_projection_cache(affected_before);
        state().pending_membership_instance_ids.insert(instance->id().id);
        return dup_json(json{{"ok", true}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        // Non-std throw (M4 probe caught one escaping a partial-install
        // init): never let a C++ exception cross the extern "C" seam.
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_set_model_transform(
    int object_idx, int volume_idx, int instance_idx,
    const char* instance_transform_json, const char* volume_transform_json) {
    try {
        auto& model = state().model;
        if (object_idx < 0 || object_idx >= static_cast<int>(model.objects.size()))
            return error_json("object index out of range");
        auto& object = model.objects[static_cast<size_t>(object_idx)];
        if (volume_idx < 0 || volume_idx >= static_cast<int>(object->volumes.size()))
            return error_json("volume index out of range");
        if (instance_idx < 0 || instance_idx >= static_cast<int>(object->instances.size()))
            return error_json("instance index out of range");
        auto instance_transform = json::parse(instance_transform_json ? instance_transform_json : "");
        auto volume_transform = json::parse(volume_transform_json ? volume_transform_json : "");
        auto instance = object->instances[static_cast<size_t>(instance_idx)]->get_transformation();
        auto volume = object->volumes[static_cast<size_t>(volume_idx)]->get_transformation();
        const auto previous_instance = instance;
        const auto previous_volume = volume;
        const auto affected_before = member_plate_ids_for_instances({
            object->instances[static_cast<size_t>(instance_idx)]->id().id});
        set_transform(instance, instance_transform);
        set_transform(volume, volume_transform);
        object->instances[static_cast<size_t>(instance_idx)]->set_transformation(instance);
        object->volumes[static_cast<size_t>(volume_idx)]->set_transformation(volume);
        if (instance != previous_instance || volume != previous_volume) object->config.touch();
        object->invalidate_bounding_box();
        if (transform_geometry_changed(previous_instance, instance) ||
            transform_geometry_changed(previous_volume, volume))
            Neo::Bridge::PrimeTower::invalidate_projection_cache(affected_before);
        // Slicing synchronizes every rendered composite before starting the
        // job. Re-emitting an identical transform is not an editing
        // transaction and must not advance a plate's input revision; doing
        // so would make retained results on other plates look stale merely
        // because Preview switched plates and started its target slice.
        if (instance != previous_instance || volume != previous_volume)
            state().pending_membership_instance_ids.insert(
                object->instances[static_cast<size_t>(instance_idx)]->id().id);
        return dup_json(json{{"ok", true}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Apply a complete renderer gesture as one Worker mutation.  The application
// intentionally sends every affected CompositeID together: validate the full
// request and the transaction revision first, then publish all transforms and
// one plate-session receipt, or leave the live model untouched.
EMSCRIPTEN_KEEPALIVE const char* orc_set_model_transforms(
    const char* transaction_id_cstr, const char* transforms_json, const char* operation_cstr)
{
    struct StagedTransform {
        ModelObject* object;
        ModelInstance* instance;
        ModelVolume* volume;
        Slic3r::Geometry::Transformation next_instance;
        Slic3r::Geometry::Transformation next_volume;
        Slic3r::Geometry::Transformation previous_instance;
        Slic3r::Geometry::Transformation previous_volume;
    };
    struct SavedInstance {
        ModelObject* object;
        ModelInstance* instance;
        std::size_t index;
        Slic3r::Geometry::Transformation previous;
        double min_z;
        bool has_geometry;
    };
    try {
        const double profile_started_at = Neo::Bridge::Performance::now_ms();
        const std::string transaction_id = transaction_id_cstr ? transaction_id_cstr : "";
        auto& active = state().active_history_transaction;
        if (!active || active->id != transaction_id)
            return error_json("history transaction is stale or belongs to another writer");
        if (active->base_history_revision != state().history_revision)
            return error_json("history transaction revision is stale");
        const std::string operation = operation_cstr ? operation_cstr : "";
        if (operation != "direct" && operation != "move" && operation != "rotate" && operation != "scale")
            return error_json("invalid transform operation");

        const double input_decode_started_at = Neo::Bridge::Performance::now_ms();
        const json requests = json::parse(transforms_json ? transforms_json : "");
        const double input_decode_finished_at = Neo::Bridge::Performance::now_ms();
        if (!requests.is_array() || requests.empty())
            return error_json("transforms must be a non-empty array");

        const double validation_started_at = Neo::Bridge::Performance::now_ms();
        std::vector<StagedTransform> staged;
        staged.reserve(requests.size());
        std::set<std::tuple<int, int, int>> identities;
        std::map<ModelInstance*, Slic3r::Geometry::Transformation> instance_updates;
        std::map<ModelVolume*, Slic3r::Geometry::Transformation> volume_updates;
        for (const auto& request : requests) {
            if (!request.is_object()) return error_json("transform request must be an object");
            const int object_idx = request.at("objectIdx").get<int>();
            const int volume_idx = request.at("volumeIdx").get<int>();
            const int instance_idx = request.at("instanceIdx").get<int>();
            if (!identities.emplace(object_idx, volume_idx, instance_idx).second)
                return error_json("transform request contains a duplicate composite id");
            auto& model = state().model;
            if (object_idx < 0 || object_idx >= static_cast<int>(model.objects.size()))
                return error_json("object index out of range");
            auto* object = model.objects[static_cast<size_t>(object_idx)];
            if (volume_idx < 0 || volume_idx >= static_cast<int>(object->volumes.size()))
                return error_json("volume index out of range");
            if (instance_idx < 0 || instance_idx >= static_cast<int>(object->instances.size()))
                return error_json("instance index out of range");
            auto next_instance = object->instances[static_cast<size_t>(instance_idx)]->get_transformation();
            auto next_volume = object->volumes[static_cast<size_t>(volume_idx)]->get_transformation();
            set_transform(next_instance, request.at("instanceTransform"));
            set_transform(next_volume, request.at("volumeTransform"));
            auto* instance = object->instances[static_cast<size_t>(instance_idx)];
            auto* volume = object->volumes[static_cast<size_t>(volume_idx)];
            const auto [instance_it, new_instance] = instance_updates.emplace(instance, next_instance);
            const auto [volume_it, new_volume] = volume_updates.emplace(volume, next_volume);
            if ((!new_instance && instance_it->second != next_instance) ||
                (!new_volume && volume_it->second != next_volume))
                return error_json("transform request contains conflicting shared transforms");
            staged.push_back({object, instance, volume, next_instance, next_volume,
                object->instances[static_cast<size_t>(instance_idx)]->get_transformation(),
                object->volumes[static_cast<size_t>(volume_idx)]->get_transformation()});
        }
        std::set<std::size_t> affected_instances;
        std::set<ModelObject*> changed_volume_objects;
        for (const auto& item : staged) {
            if (item.next_instance != item.previous_instance || item.next_volume != item.previous_volume)
                affected_instances.insert(item.instance->id().id);
            if (item.next_volume != item.previous_volume)
                changed_volume_objects.insert(item.object);
        }
        // A volume is shared by every instance of its object, even if only one
        // renderer composite carried that part in this gesture.
        for (const auto* object : changed_volume_objects) append_instance_ids(*object, affected_instances);
        std::set<ModelObject*> touched_objects;
        for (const auto& item : staged) touched_objects.insert(item.object);
        std::vector<SavedInstance> saved_instances;
        for (auto* object : touched_objects) {
            const bool has_geometry = std::any_of(object->volumes.begin(), object->volumes.end(),
                [](const ModelVolume* volume) { return volume->is_model_part() && !volume->mesh().its.indices.empty(); });
            for (std::size_t i = 0; i < object->instances.size(); ++i) {
                auto* instance = object->instances[i];
                if (!affected_instances.count(instance->id().id)) continue;
                const double min_z = operation != "direct" && object->auto_drop && has_geometry
                    ? object->get_instance_min_z(i) : 0.0;
                saved_instances.push_back({object, instance, i, instance->get_transformation(), min_z, has_geometry});
            }
        }
        const double validation_finished_at = Neo::Bridge::Performance::now_ms();

        const double membership_lookup_started_at = Neo::Bridge::Performance::now_ms();
        const auto before_revisions = state().plate_input_revisions;
        const auto before_members = state().instance_plate_ids;
        const auto before_outside = state().plate_out_of_bounds_ids;
        const auto before_parked = state().parked_instance_ids;
        const auto before_pending = state().pending_membership_instance_ids;
        const auto before_lifecycle = state().plate_runtime_registry.capture_lifecycle();
        const double membership_lookup_finished_at = Neo::Bridge::Performance::now_ms();
        const double mutation_started_at = Neo::Bridge::Performance::now_ms();
        try {
            for (const auto& item : staged) {
                item.instance->set_transformation(item.next_instance);
                item.volume->set_transformation(item.next_volume);
                item.object->invalidate_bounding_box();
            }
            std::map<std::size_t, Vec3d> corrected;
            if (operation != "direct") {
                for (const auto& entry : saved_instances) {
                    if (!entry.object->auto_drop || !entry.has_geometry) continue;
                    const double min_z = entry.object->get_instance_min_z(entry.index);
                    const bool snap = operation == "move" ? min_z > SINKING_Z_THRESHOLD
                        : entry.min_z >= SINKING_Z_THRESHOLD || min_z > SINKING_Z_THRESHOLD;
                    if (!std::isfinite(min_z) || !snap || min_z == 0.0) continue;
                    entry.object->translate_instance(entry.index, Vec3d(0, 0, -min_z));
                    corrected.emplace(entry.instance->id().id, Vec3d::Zero());
                }
            }
            std::set<std::size_t> final_affected;
            bool projection_geometry_changed = false;
            for (const auto& entry : saved_instances) {
                const auto& current = entry.instance->get_transformation();
                if (current != entry.previous) final_affected.insert(entry.instance->id().id);
                projection_geometry_changed = projection_geometry_changed || transform_geometry_changed(entry.previous, current);
            }
            for (const auto& item : staged) {
                if (item.volume->get_transformation() != item.previous_volume)
                    append_instance_ids(*item.object, final_affected);
                projection_geometry_changed = projection_geometry_changed ||
                    transform_geometry_changed(item.previous_volume, item.volume->get_transformation());
            }
            const auto affected_before = member_plate_ids_for_instances(final_affected);
            if (projection_geometry_changed)
                Neo::Bridge::PrimeTower::invalidate_projection_cache(affected_before);
            const double mutation_finished_at = Neo::Bridge::Performance::now_ms();
            const double membership_reflow_started_at = Neo::Bridge::Performance::now_ms();
            if (!final_affected.empty()) rebuild_plate_membership(true, &final_affected);
            const auto mutation = plate_mutation_snapshot(affected_before, {"model-transform"},
                                                           reflow_instance_transforms(corrected), &final_affected);
            const double membership_reflow_finished_at = Neo::Bridge::Performance::now_ms();
            const double response_started_at = Neo::Bridge::Performance::now_ms();
            const std::string response = mutation.dump();
            char* result = dup_json(response);
            const double response_finished_at = Neo::Bridge::Performance::now_ms();
            Neo::Bridge::Performance::record("set_model_transforms", {
                {"input_json_decode", input_decode_finished_at - input_decode_started_at},
                {"request_validation_target_resolution", validation_finished_at - validation_started_at},
                {"transform_mutation", mutation_finished_at - mutation_started_at},
                {"plate_membership_reflow", (membership_lookup_finished_at - membership_lookup_started_at) +
                    (membership_reflow_finished_at - membership_reflow_started_at)},
                {"response_json_serialization", response_finished_at - response_started_at},
                {"total", Neo::Bridge::Performance::now_ms() - profile_started_at},
            });
            return result;
        } catch (...) {
            for (const auto& item : staged) {
                item.volume->set_transformation(item.previous_volume);
                item.object->invalidate_bounding_box();
            }
            for (const auto& entry : saved_instances) {
                entry.instance->set_transformation(entry.previous);
                entry.object->invalidate_bounding_box();
            }
            state().plate_input_revisions = before_revisions;
            state().instance_plate_ids = before_members;
            state().plate_out_of_bounds_ids = before_outside;
            state().parked_instance_ids = before_parked;
            state().pending_membership_instance_ids = before_pending;
            state().plate_runtime_registry.restore_lifecycle(before_lifecycle);
            throw;
        }
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Read-only model structure: objects, their parts (volumes), and instances.
// Returns stable ObjectIDs (for React keys and selection restoration) plus
// current positional indices (for operation dispatch and display). Read-only,
// so it does not invalidate the current Print.
EMSCRIPTEN_KEEPALIVE const char* orc_get_model_structure() {
    try {
        return dup_json(json{{"ok", true}, {"objects", model_structure_json()}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// -------------------------------------------------------------------------
// Step 2: non-destructive model metadata operations (stable ObjectID input).
// Every successful mutation invalidates the current Print/G-code result so
// the renderer cannot continue to display a stale slice. Resolving by stable
// IDs (rather than positional indices) means a structural mutation elsewhere
// cannot silently target the wrong entity — see spec/ObjectList-and-Parts.md §7.
// -------------------------------------------------------------------------

EMSCRIPTEN_KEEPALIVE const char* orc_invalidate_cut_info(double object_id) {
    try {
        const auto id = to_object_id(object_id);
        ModelObject* object = id ? find_object_by_id(*id) : nullptr;
        if (!object) return error_json("object not found");
        if (!object->is_cut()) return error_json("object has no cut information");

        // Copy the complete identity before invalidating any member, including
        // the selected object itself. Re-cuts may share an ID but differ in checksum.
        const CutObjectBase family = object->cut_id;
        for (ModelObject* member : state().model.objects)
            if (member->cut_id.is_equal(family))
                member->invalidate_cut();
        return dup_json(json{{"ok", true}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_rename_object(double object_id, const char* name_cstr) {
    try {
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        if (name_cstr == nullptr) return error_json("name is required");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        obj->name = name_cstr;
        obj->config.touch();
        // A rename does not change geometry, but it does change the object's
        // reported name; the existing Print/G-code is still considered stale.
        return dup_json(json{{"ok", true}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_rename_volume(double volume_id, const char* name_cstr) {
    try {
        const auto id = to_object_id(volume_id);
        if (!id) return error_json("volume id must be a positive integer");
        if (name_cstr == nullptr) return error_json("name is required");
        ModelVolume* vol = find_volume_by_id(*id);
        if (vol == nullptr) return error_json("volume not found");
        vol->name = name_cstr;
        vol->get_object()->config.touch();
        return dup_json(json{{"ok", true}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_set_volume_type(double volume_id, const char* type_cstr) {
    try {
        const auto id = to_object_id(volume_id);
        if (!id) return error_json("volume id must be a positive integer");
        if (type_cstr == nullptr) return error_json("type is required");
        const auto new_type = volume_type_from_string(type_cstr);
        if (!new_type) return error_json("invalid volume type");
        ModelVolume* vol = find_volume_by_id(*id);
        if (vol == nullptr) return error_json("volume not found");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*vol->get_object(), affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        // Upstream last-solid-part guard (GUI_ObjectList): refuse to turn the
        // only MODEL_PART into a non-print volume.
        if (*new_type != ModelVolumeType::MODEL_PART && vol->is_the_only_one_part())
            return error_json("changing the last solid part is not allowed");
        vol->set_type(*new_type);
        vol->get_object()->config.touch();
        // The type changes which volumes compose the print mesh; drop the cached
        // object bounds so a later getModelMesh / slice recomputes them.
        vol->get_object()->invalidate_bounding_box();
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Auto Drop belongs to the object, including all of its instances. Resolve the
// entire selection before changing it; enabling follows Orca's object-list
// action and drops the object's instances together using its first instance.
EMSCRIPTEN_KEEPALIVE const char* orc_set_objects_auto_drop(const char* object_ids_json, double enabled) {
    struct SavedObject {
        ModelObject* object;
        bool auto_drop;
        std::vector<Slic3r::Geometry::Transformation> instances;
    };
    try {
        const auto ids = parse_positive_id_array(json::parse(object_ids_json ? object_ids_json : ""));
        if (!ids) return error_json("no object ids");
        std::vector<SavedObject> saved;
        saved.reserve(ids->size());
        for (const auto id : *ids) {
            ModelObject* object = find_object_by_id(id);
            if (!object) return error_json("object not found");
            SavedObject entry{object, object->auto_drop, {}};
            for (const auto* instance : object->instances)
                entry.instances.push_back(instance->get_transformation());
            saved.push_back(std::move(entry));
        }
        auto& live = state();
        const auto old_members = live.instance_plate_ids;
        const auto old_outside = live.plate_out_of_bounds_ids;
        const auto old_parked = live.parked_instance_ids;
        const auto old_revisions = live.plate_input_revisions;
        const auto old_pending = live.pending_membership_instance_ids;
        const auto old_lifecycle = live.plate_runtime_registry.capture_lifecycle();
        try {
            std::set<std::size_t> moved;
            std::map<std::size_t, Vec3d> changed;
            for (auto& entry : saved) {
                auto* object = entry.object;
                object->auto_drop = enabled != 0.0;
                const bool has_mesh = std::any_of(object->volumes.begin(), object->volumes.end(),
                    [](const ModelVolume* volume) { return volume->is_model_part() && !volume->mesh().empty(); });
                if (object->auto_drop && has_mesh && !object->instances.empty())
                    object->ensure_on_bed();
                for (std::size_t i = 0; i < object->instances.size(); ++i) {
                    auto* instance = object->instances[i];
                    if (instance->get_transformation() != entry.instances[i]) {
                        moved.insert(instance->id().id);
                        changed.emplace(instance->id().id, Vec3d::Zero());
                    }
                }
            }
            const auto before = member_plate_ids_for_instances(moved);
            if (!moved.empty()) rebuild_plate_membership(true, &moved);
            const auto mutation = plate_mutation_snapshot(before, {"model-transform"},
                reflow_instance_transforms(changed), &moved);
            return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
        } catch (...) {
            for (const auto& entry : saved) {
                entry.object->auto_drop = entry.auto_drop;
                for (std::size_t i = 0; i < entry.instances.size(); ++i)
                    entry.object->instances[i]->set_transformation(entry.instances[i]);
                entry.object->invalidate_bounding_box();
            }
            live.instance_plate_ids = old_members;
            live.plate_out_of_bounds_ids = old_outside;
            live.parked_instance_ids = old_parked;
            live.plate_input_revisions = old_revisions;
            live.pending_membership_instance_ids = old_pending;
            live.plate_runtime_registry.restore_lifecycle(old_lifecycle);
            throw;
        }
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_set_object_printable(double object_id, double printable) {
    try {
        const auto id = to_object_id(object_id);
        if (!id) return error_json("object id must be a positive integer");
        ModelObject* obj = find_object_by_id(*id);
        if (obj == nullptr) return error_json("object not found");
        std::set<std::size_t> affected_instances;
        append_instance_ids(*obj, affected_instances);
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        // Object row toggles are an aggregate: set the object-level gate AND
        // every instance so the per-instance rows and ModelInstance::is_printable()
        // stay consistent (model_object->printable is an extra gate that would
        // otherwise disagree with the per-instance flags).
        const bool value = printable != 0.0;
        obj->printable = value;
        for (auto& inst : obj->instances)
            inst->printable = value;
        obj->config.touch();
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_set_instance_printable(double instance_id, double printable) {
    try {
        const auto id = to_object_id(instance_id);
        if (!id) return error_json("instance id must be a positive integer");
        ModelInstance* inst = find_instance_by_id(*id);
        if (inst == nullptr) return error_json("instance not found");
        const std::set<std::size_t> affected_instances{inst->id().id};
        const auto affected_before = member_plate_ids_for_instances(affected_instances);
        inst->printable = printable != 0.0;
        inst->get_object()->config.touch();
        rebuild_plate_membership(true);
        const auto mutation = plate_mutation_snapshot(affected_before, {"model-structure"},
                                                       json::array(), &affected_instances);
        return dup_json(attach_plate_mutation(json{{"ok", true}}, mutation).dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

EMSCRIPTEN_KEEPALIVE const char* orc_get_model_mesh() {
    try {
        ModelGeometryReply response = model_mesh_json();
        char* result = dup_json(response.value.dump());
        if (result != nullptr) response.transfer_buffers();
        return result;
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        // Non-std throw (M4 probe caught one escaping a partial-install
        // init): never let a C++ exception cross the extern "C" seam.
        return error_json("unknown C++ exception");
    }
}

// Targeted history projection. The timestamped restore remains authoritative;
// this read materializes only the stable object IDs named by its SceneDelta.
EMSCRIPTEN_KEEPALIVE const char* orc_get_model_scene_patch(const char* object_ids_cstr) {
    try {
        const json request = json::parse(object_ids_cstr ? object_ids_cstr : "");
        const json& requested = request.at("object_ids");
        const auto& known_json = request.at("known_volume_ids");
        const json known_paint_json = parse_known_paint_keys(request.at("known_paint_keys"));
        const auto known = known_json.is_array() && known_json.empty()
            ? std::optional<std::vector<std::size_t>>(std::vector<std::size_t>{})
            : parse_positive_id_array(known_json);
        if (!known) return error_json("scene patch known volume ids must be positive integers");
        if (!known_paint_json.is_array())
            return error_json("scene patch known paint keys must be strings");
        if (!requested.is_array()) return error_json("scene patch object ids must be an array");
        std::set<std::size_t> object_ids;
        for (const auto& value : requested) {
            std::uint64_t id = 0;
            if (value.is_number_unsigned()) {
                id = value.get<std::uint64_t>();
            } else if (value.is_number_integer()) {
                const auto signed_id = value.get<std::int64_t>();
                if (signed_id > 0) id = static_cast<std::uint64_t>(signed_id);
            }
            if (id == 0 || id > std::numeric_limits<std::size_t>::max())
                return error_json("scene patch object ids must be positive integers");
            object_ids.insert(static_cast<std::size_t>(id));
        }
        std::set<std::string> known_paint_keys;
        for (const auto& key : known_paint_json) {
            const std::string native_key = key.get<std::string>();
            if (native_key.empty() || native_key.size() > 128)
                return error_json("scene patch known paint keys must be non-empty and bounded");
            known_paint_keys.insert(native_key);
        }
        json object_order = json::array();
        for (const auto* object : state().model.objects) object_order.push_back(object->id().id);
        ModelGeometryReply response = model_mesh_json(&object_ids,
            std::set<std::size_t>(known->begin(), known->end()), known_paint_keys);
        response.value["object_order"] = std::move(object_order);
        response.value["objects"] = model_structure_json_filtered(&object_ids);
        char* result = dup_json(response.value.dump());
        if (result != nullptr) response.transfer_buffers();
        return result;
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

// Focused native smoke hook: count costly native facet reconstruction calls.
EMSCRIPTEN_KEEPALIVE const char* orc_test_get_model_paint_decode_count() {
    try {
        return dup_json(json{{"ok", true}, {"paint_facet_decode_count", paint_facet_decode_count},
            {"paint_resource_hash_count", paint_resource_hash_count}}.dump());
    } catch (const std::exception& e) {
        return error_json(e.what());
    } catch (...) {
        return error_json("unknown C++ exception");
    }
}

} // extern "C"
