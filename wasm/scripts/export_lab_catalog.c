/*
 * Frost DSP Lab — Single-Source-of-Truth Effect Catalog Exporter
 *
 * Reads the unmodified Frost C headers (engine/control_catalog.h, engine/metadata.h,
 * engine/load_budget.h, engine/effect.h, firmware/version.h) and emits a rich JSON
 * catalog for the Frost DSP Lab web workbench.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "firmware/version.h"
#include "engine/chain.h"
#include "engine/control_catalog.h"
#include "engine/effect.h"
#include "engine/load_budget.h"
#include "engine/metadata.h"

static void write_json_str(FILE *f, const char *s) {
    fputc('"', f);
    for (; s && *s; ++s) {
        if (*s == '"' || *s == '\\') fputc('\\', f);
        else if (*s == '\n') { fputs("\\n", f); continue; }
        fputc(*s, f);
    }
    fputc('"', f);
}

static const char *workspace_name(unsigned ws) {
    switch (ws) {
        case FROST_WORKSPACE_NONE: return "none";
        case FROST_WORKSPACE_IR: return "ir";
        case FROST_WORKSPACE_DELAY: return "delay";
        case FROST_WORKSPACE_MODULATION: return "mod";
        case FROST_WORKSPACE_REVERB: return "reverb";
        default: return "none";
    }
}

int main(int argc, char **argv) {
    const char *out_path = argc > 1 ? argv[1] : "web-lab/public/catalog.json";
    FILE *f = fopen(out_path, "w");
    unsigned c, k, t, p;

    if (!f) {
        fprintf(stderr, "Failed to open %s for writing\n", out_path);
        return 1;
    }

    fprintf(f, "{\n");
    fprintf(f, "  \"catalogSchemaVersion\": 2,\n");
    fprintf(f, "  \"wasmApiVersion\": 2,\n");
    fprintf(f, "  \"firmwareVersion\": ");
    write_json_str(f, FROST_VERSION);
    fprintf(f, ",\n");
    fprintf(f, "  \"nativeSampleRate\": 44100,\n");
    fprintf(f, "  \"nativeBlockSize\": 64,\n");
    fprintf(f, "  \"slotCount\": %u,\n", FROST_SLOTS);
    fprintf(f, "  \"effectCount\": %u,\n", FROST_EFFECTS);
    fprintf(f, "  \"limits\": {\n");
    fprintf(f, "    \"ir\": %u,\n", FROST_IR_WORKSPACES);
    fprintf(f, "    \"delay\": %u,\n", FROST_DELAY_WORKSPACES);
    fprintf(f, "    \"mod\": %u,\n", FROST_MOD_WORKSPACES);
    fprintf(f, "    \"reverb\": %u,\n", FROST_REVERB_WORKSPACES);
    fprintf(f, "    \"cycleBase\": %u,\n", FROST_LOAD_BASE_CYCLES);
    fprintf(f, "    \"cycleBudget\": %u,\n", FROST_LOAD_BUDGET_CYCLES);
    fprintf(f, "    \"cycleDeadline\": 278494\n");
    fprintf(f, "  },\n");

    fprintf(f, "  \"categories\": [\n");
    for (c = 0; c < FROST_CATEGORIES; ++c) {
        fprintf(f, "    {\"id\": %u, \"name\": ", c);
        write_json_str(f, frost_category_names[c]);
        fprintf(f, ", \"effectIds\": [");
        for (k = frost_picker_start[c]; k < frost_picker_start[c + 1]; ++k) {
            if (k > frost_picker_start[c]) fputs(", ", f);
            fprintf(f, "%u", (unsigned)frost_picker_types[k]);
        }
        fprintf(f, "]}%s\n", c + 1 < FROST_CATEGORIES ? "," : "");
    }
    fprintf(f, "  ],\n");

    fprintf(f, "  \"rv6ModeCycles\": [");
    for (k = 0; k < 5u; ++k) {
        if (k) fputs(", ", f);
        fprintf(f, "%u", (unsigned)frost_load_rv6_mode[k]);
    }
    fprintf(f, "],\n");

    fprintf(f, "  \"effects\": [\n");
    for (t = 0; t < FROST_EFFECTS; ++t) {
        const FrostControlEffect *ce = &frost_control_effects[t];
        const FrostEffect *de = frost_effect_find(t);
        unsigned ws = frost_type_workspace(t);
        unsigned is_stereo = frost_type_is_stereo(t);
        unsigned cat = frost_type_category(t);

        fprintf(f, "    {\n");
        fprintf(f, "      \"id\": %u,\n", t);
        fprintf(f, "      \"short\": "); write_json_str(f, ce->short_name); fprintf(f, ",\n");
        fprintf(f, "      \"name\": "); write_json_str(f, ce->name); fprintf(f, ",\n");
        fprintf(f, "      \"dspName\": "); write_json_str(f, de ? de->name : ce->short_name); fprintf(f, ",\n");
        fprintf(f, "      \"category\": %u,\n", cat);
        fprintf(f, "      \"categoryName\": "); write_json_str(f, frost_category_names[cat]); fprintf(f, ",\n");
        fprintf(f, "      \"workspace\": "); write_json_str(f, workspace_name(ws)); fprintf(f, ",\n");
        fprintf(f, "      \"isStereo\": %s,\n", is_stereo ? "true" : "false");
        fprintf(f, "      \"cycleCost\": %u,\n", (unsigned)frost_load_cost[t]);
        fprintf(f, "      \"params\": [\n");

        for (p = 0; p < ce->count; ++p) {
            const FrostControlParameter *q = &ce->p[p];
            const char *hint = frost_control_hint(t, p);
            float dsp_min = de && p < de->parameter_count ? de->parameters[p].minimum : 0.0f;
            float dsp_max = de && p < de->parameter_count ? de->parameters[p].maximum : 1.0f;
            float dsp_init = de && p < de->parameter_count ? de->parameters[p].initial : 0.0f;
            unsigned stepped = (de && p < de->parameter_count && (de->parameters[p].flags & FROST_PARAM_STEPPED)) ? 1u : 0u;

            fprintf(f, "        {\"index\": %u, \"name\": ", p);
            write_json_str(f, q->name);
            fprintf(f, ", \"unit\": ");
            write_json_str(f, q->unit);
            fprintf(f, ", \"min\": %d, \"max\": %d, \"step\": %d, \"initial\": %d, \"scale\": %d",
                    q->minimum, q->maximum, q->step, q->initial, q->scale);
            fprintf(f, ", \"dspMin\": %.6g, \"dspMax\": %.6g, \"dspInitial\": %.6g, \"stepped\": %s",
                    (double)dsp_min, (double)dsp_max, (double)dsp_init, stepped ? "true" : "false");
            if (hint && hint[0]) {
                fprintf(f, ", \"hint\": ");
                write_json_str(f, hint);
            }
            if (q->labels) {
                fprintf(f, ", \"labels\": [");
                for (k = 0; k <= (unsigned)(q->maximum - q->minimum); ++k) {
                    if (k) fputs(", ", f);
                    write_json_str(f, q->labels[k]);
                }
                fputc(']', f);
            }
            fprintf(f, "}%s\n", p + 1 < ce->count ? "," : "");
        }
        fprintf(f, "      ]\n");
        fprintf(f, "    }%s\n", t + 1 < FROST_EFFECTS ? "," : "");
    }
    fprintf(f, "  ]\n");
    fprintf(f, "}\n");

    fclose(f);
    printf("[Frost Catalog] Exported %u effects to %s\n", FROST_EFFECTS, out_path);
    return 0;
}
