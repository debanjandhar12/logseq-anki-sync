import {LogseqProxy} from "../logseq/LogseqProxy";
import type {PluginSettings} from "../settings";
import logseq_anki_sync_js from "./_logseq_anki_sync.js?string";
import logseq_anki_sync_css from "./_logseq_anki_sync.scss?inline";
import logseq_anki_sync_back_css from "./_logseq_anki_sync_back.css?inline";
import logseq_anki_sync_back_js from "./_logseq_anki_sync_back.js?string";
import logseq_anki_sync_front_css from "./_logseq_anki_sync_front.css?inline";
import logseq_anki_sync_front_js from "./_logseq_anki_sync_front.js?string";
import template from "./template.html?raw";

function getTemplateWithFieldOptions(ankiFieldOptions: PluginSettings["ankiFieldOptions"]) {
    if (!Array.isArray(ankiFieldOptions)) return template;

    let modifiedField = "{{cloze:Text}}";
    if (ankiFieldOptions.includes("tts")) {
        modifiedField = "{{tts en_US:" + modifiedField.substring(2);
    }
    if (ankiFieldOptions.includes("furigana")) {
        modifiedField = "{{furigana:" + modifiedField.substring(2);
    }
    if (ankiFieldOptions.includes("kanji")) {
        modifiedField = "{{kanji:" + modifiedField.substring(2);
    }
    if (ankiFieldOptions.includes("kana")) {
        modifiedField = "{{kana:" + modifiedField.substring(2);
    }
    if (ankiFieldOptions.includes("tags")) {
        modifiedField = modifiedField + `{{#Tags}}<br/><br/><sub>Tags: {{Tags}}</sub>{{/Tags}}`;
    }
    if (ankiFieldOptions.includes("rtl")) {
        modifiedField = "<div dir='rtl'>" + modifiedField + "</div>";
    }
    return template.replace("{{cloze:Text}}", modifiedField);
}

export function getTemplateFront() {
    return getTemplateForSide("front");
}

export function getTemplateBack() {
    return getTemplateForSide("back");
}

function getTemplateForSide(side: "front" | "back") {
    const {ankiFieldOptions, ankiTemplateCustomScripts} = LogseqProxy.Settings.getPluginSettings();
    const sideField =
        side === "front" ? "User Controlled Field (Front)" : "User Controlled Field (Back)";
    return `${getTemplateWithFieldOptions(ankiFieldOptions)}
        {{#${sideField}}}<div class="user-controlled-field-${side}">{{${sideField}}}</div>{{/${sideField}}}
        {{#User Controlled Field (Both)}}<div class="user-controlled-field-both">{{User Controlled Field (Both)}}</div>{{/User Controlled Field (Both)}}
        <span style="display: none" class="anki-card-${side}-side"></span>
        <link rel="stylesheet" href="_logseq_anki_sync_${side}.css">
        ${getRuntimeScripts(side, ankiTemplateCustomScripts)}`;
}

function getRuntimeScripts(side: "front" | "back", customScripts?: string) {
    const scriptMarkup =
        typeof customScripts === "string" && customScripts.trim()
            ? `\n        ${customScripts}`
            : "";
    // Keep all three load triggers for compatibility with Anki clients, but only
    // dispatch after the card markup, runtimes, and custom scripts.
    return `<script src="_logseq_anki_sync.js"></script>
        <script src="_logseq_anki_sync_${side}.js" type="text/javascript"></script>${scriptMarkup}
        <script async="false" defer="false">window.dispatchEvent(new Event("load"));</script>
        <script>window.dispatchEvent(new Event("load"));</script>
        <script defer="defer">window.dispatchEvent(new Event("load"));</script>`;
}

export function getTemplateMediaFiles() {
    return {
        "_logseq_anki_sync.css": logseq_anki_sync_css,
        "_logseq_anki_sync_front.css": logseq_anki_sync_front_css,
        "_logseq_anki_sync_back.css": logseq_anki_sync_back_css,
        "_logseq_anki_sync.js": logseq_anki_sync_js,
        "_logseq_anki_sync_front.js": logseq_anki_sync_front_js,
        "_logseq_anki_sync_back.js": logseq_anki_sync_back_js
    };
}
