#include "bridge_model_operations.hpp"
#include "bridge_plate.hpp"
#include "bridge_profiles.hpp"
#include "libslic3r/MeshRepair.hpp"

#include <algorithm>
#include <emscripten/emscripten.h>

namespace Slic3r::Neo::Bridge {
using namespace ModelOperations;
using namespace PlateSession;

// Each staged volume belongs to this history transaction. Aborting or closing
// the transaction also releases results the caller did not choose to publish.
struct ModelRepairDraft {
    struct Part {
        size_t object_id;
        std::unique_ptr<Model> holder;
    };
    std::map<size_t, Part> parts;
};

static BridgeState::HistoryTransaction& repair_transaction()
{
    auto& live = state();
    if (!live.active_history_transaction || !live.nested_history_transactions.empty() ||
        live.history_revision != live.active_history_transaction->base_history_revision)
        throw std::invalid_argument("Fix Model requires an active project transaction");
    return *live.active_history_transaction;
}

extern "C" EMSCRIPTEN_KEEPALIVE const char* orc_prepare_model_repair(double object_id, double volume_id, int keep_painting)
{
    try {
        auto& transaction = repair_transaction();
        const auto* source = find_volume_by_id(to_object_id(volume_id).value_or(0));
        if (!source || source->get_object()->id().id != object_id)
            throw std::invalid_argument("The selected part no longer exists");
        auto holder = std::make_unique<Model>();
        auto* candidate = holder->add_object()->add_volume(*source);
        MeshRepairStats stats;
        std::string error;
        if (!candidate->repair(keep_painting != 0, &stats, &error))
            return Profiles::duplicate_json(json{{"ok", true}, {"outcome", "failed"}, {"reason", error}}.dump());
        if (!stats.modified)
            return Profiles::duplicate_json(R"({"ok":true,"outcome":"unchanged"})");
        const json result{{"ok", true}, {"outcome", "repaired"}, {"volumeId", candidate->id().id},
                          {"paintingRemoved", source->is_any_painted() && !candidate->is_any_painted()}};
        if (!transaction.model_repair) transaction.model_repair = std::make_shared<ModelRepairDraft>();
        transaction.model_repair->parts.insert_or_assign(source->id().id,
            ModelRepairDraft::Part{source->get_object()->id().id, std::move(holder)});
        return Profiles::duplicate_json(result.dump());
    } catch (const std::exception& error) { return Profiles::error_json(error.what()); }
}

extern "C" EMSCRIPTEN_KEEPALIVE const char* orc_apply_model_repairs(const char* ids_json)
{
    try {
        auto& transaction = repair_transaction();
        const auto ids = parse_positive_id_array(json::parse(ids_json ? ids_json : ""));
        if (!ids || !transaction.model_repair) throw std::invalid_argument("No prepared model repairs");
        auto draft = std::move(transaction.model_repair);
        std::set<ModelObject*> objects;
        std::set<size_t> instances;
        for (const size_t id : *ids) {
            const auto prepared = draft->parts.find(id);
            auto* volume = find_volume_by_id(id);
            if (prepared == draft->parts.end() || !volume || volume->get_object()->id().id != prepared->second.object_id)
                throw std::invalid_argument("The prepared repair is stale");
            objects.insert(volume->get_object());
        }
        for (auto* object : objects)
            for (const auto* instance : object->instances) instances.insert(instance->id().id);
        const auto before = member_plate_ids_for_instances(instances);
        for (const size_t id : *ids) {
            const auto& part = draft->parts.at(id);
            auto* object = find_object_by_id(part.object_id);
            const auto position = std::find_if(object->volumes.begin(), object->volumes.end(),
                [id](const auto* volume) { return volume->id().id == id; }) - object->volumes.begin();
            // add_volume copies the repaired volume with its new IDs and the live
            // parent. Keep its original position without last-part normalization.
            object->add_volume(*part.holder->objects.front()->volumes.front());
            std::swap(object->volumes[position], object->volumes.back());
            delete object->volumes.back();
            object->volumes.pop_back();
            object->config.touch();
        }
        for (auto* object : objects) {
            object->invalidate_bounding_box();
            object->ensure_on_bed();
        }
        rebuild_plate_membership(false, &instances);
        json transforms = json::array();
        for (const auto& ref : plate_instance_refs())
            if (instances.count(ref.instance_id)) transforms.push_back(instance_transform_record(ref));
        const auto receipt = plate_mutation_snapshot(before, {"model-structure"}, transforms, &instances);
        return Profiles::duplicate_json(attach_plate_mutation({{"ok", true}, {"objects", model_structure_json()}}, receipt).dump());
    } catch (const std::exception& error) { return Profiles::error_json(error.what()); }
}
} // namespace Slic3r::Neo::Bridge
