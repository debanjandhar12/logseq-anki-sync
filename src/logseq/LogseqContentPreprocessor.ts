import "@logseq/libs";
import type {EntityID, PageIdentity} from "@logseq/libs/dist/LSPlugin";
import _ from "lodash";
import {
    LOGSEQ_EMBDED_PAGE_REGEXP,
    LOGSEQ_PAGE_REF_REGEXP,
    LOGSEQ_RENAMED_PAGE_REF_REGEXP,
    MD_PROPERTIES_REGEXP,
    ORG_PROPERTIES_REGEXP
} from "../constants";
import objectHashOptimized from "../utils/objectHashOptimized";
import pMemoize, {pMemoizeClear} from "../utils/pMemoizeWithClone";
import {safeReplace, safeReplaceAsync} from "../utils/utils";
import getIDFromPage from "./getIDFromPage";
import getNameFromPage from "./getNameFromPage";
import getUUIDFromBlock from "./getUUIDFromBlock";
import {LogseqAppInfoFetcher} from "./LogseqAppInfoFetcher";
import {LogseqPropertiesHelper} from "./LogseqPropertiesHelper";
import {LogseqProxy} from "./LogseqProxy";
import {WindowParentBridge} from "./WindowParentBridge";

/**
 * INTERNAL FORMAT SPECIFICATION
 * ==============================
 *
 * LogseqContentPreprocessor normalizes Logseq content from different graph formats
 * (DB mode, Markdown, Org-mode) into a standardized internal representation before
 * HTML conversion. This acts as a backward compatibility layer.
 *
 * WHY THIS EXISTS:
 * Logseq supports three graph formats with different syntax:
 * 1. DB Mode (0.2.3+) - Uses UUIDs, namespaced properties
 * 2. Markdown Mode - File-based with markdown syntax
 * 3. Org Mode - File-based with org-mode syntax
 *
 * INTERNAL FORMAT TARGET:
 *
 * 1. PAGE REFERENCES: [[page-id]]
 *    - All page names are resolved to their ID equivalents
 *    - Example: [[My Page]] → [[12345]]
 *    - Rationale: IDs are stable across renames, work in all graph modes
 *
 * 2. PAGE EMBEDS: {{embed [[page-id]]}}
 *    - Page names in embeds are resolved to IDs
 *    - Example: {{embed [[My Page]]}} → {{embed [[12345]]}}
 *    - Rationale: Consistent with page references, enables dependency tracking
 *
 * 3. RENAMED PAGE REFERENCES: [alias]([[page-id]])
 *    - Alias text is preserved, page name resolved to ID
 *    - Example: [My Alias]([[My Page]]) → [My Alias]([[12345]])
 *    - Rationale: Display name stays user-friendly, link is stable
 *
 * 4. BLOCK REFERENCES (DB MODE SPECIAL CASE): ((block-uuid))
 *    - In DB mode, [[uuid-string]] might actually be a block reference
 *    - Checks if 36-character UUID string is a block, converts to ((uuid))
 *    - Example: [[65f3a2b1-4c8d-...]] → ((65f3a2b1-4c8d-...))
 *    - Rationale: DB mode uses [[]] for both pages and blocks, need to disambiguate
 *
 * 5. PROPERTIES: Extracted and removed from content
 *    - Markdown: "key:: value" lines → Removed, stored in properties object
 *    - Org: ":PROPERTIES:...:END:" blocks → Removed, stored in properties object
 *    - Example: "deck:: MyDeck\nContent" → content="Content", properties={deck: "MyDeck"}
 *    - Rationale: Properties are metadata, not content for display
 *
 * 6. PDF ANNOTATIONS
 *
 * 7. ASSET BACKWARD COMPATIBILITY (DB MODE):
 *    - Blocks with tags:["asset"] + type + uuid properties
 *    - Converts to: ![](../assets/{uuid}.{type}){:width "..." :height "..."}
 *    - Example: tags:["asset"], type:"png", uuid:"abc123"
 *              → ![](../assets/abc123.png)
 *    - Rationale: DB mode stores assets as blocks, need markdown representation
 *
 * 8. NODE EMBED BACKWARD COMPATIBILITY (DB MODE):
 *    - Blocks with link property (DB ID)
 *    - Converts to: {{embed ((block-uuid))}} or {{embed [[page-id]]}}
 *    - Example: link:12345 → {{embed ((65f3a2b1-...))}} or {{embed [[12345]]}}
 *    - Rationale: DB mode uses link property for embeds, need standard syntax
 *
 * 9. EXPLICIT HEADINGS (DB MODE):
 *    - Restores the Markdown prefix from the built-in heading property
 *    - Example: :logseq.property/heading:: 3 + Title → ### Title
 */

export interface PreprocessResult {
    content: string;
    properties: Record<string, any>;
    rawPropertiesStr: string;
}

export class LogseqContentPreprocessor {
    /**
     * Preprocesses Logseq content from any format (DB/MD/Org) to internal format.
     *
     * @param content - Raw Logseq block content
     * @param format - Source format: "markdown" or "org"
     * @returns Normalized content and extracted properties
     */
    static async preprocess(
        content: string,
        format: "markdown" | "org" = "markdown"
    ): Promise<PreprocessResult> {
        if (!content || typeof content !== "string" || content.trim() === "")
            return {content, properties: {}, rawPropertiesStr: ""};

        let resultContent = content;
        let properties: Record<string, any> = {};
        let rawPropertiesStr = "";

        // Step 1: Extract and remove properties
        [resultContent, properties, rawPropertiesStr] = LogseqContentPreprocessor.extractProperties(
            resultContent,
            format
        );

        // Step 2: Normalize page embeds to use UUIDs
        resultContent = await LogseqContentPreprocessor.normalizePageEmbeds(resultContent);

        // Step 3: Normalize page references to use UUIDs
        resultContent = await LogseqContentPreprocessor.normalizePageReferences(
            resultContent,
            format
        );

        // Step 4: Normalize renamed page references to use UUIDs
        resultContent =
            await LogseqContentPreprocessor.normalizeRenamedPageReferences(resultContent);

        // Step 5: Apply PDF annotation formatting
        resultContent = await LogseqContentPreprocessor.applyPdfAnnotations(
            resultContent,
            properties
        );

        // Step 6: Apply backward compatibility transformations (DB mode)
        resultContent = await LogseqContentPreprocessor.applyBackwardCompatibility(
            resultContent,
            properties,
            format
        );

        return {content: resultContent, properties, rawPropertiesStr};
    }

    /**
     * Extracts properties from content and removes them.
     * Handles both Markdown (key:: value) and Org (:PROPERTIES:) formats.
     * Returns the cleaned content, parsed properties object, and raw properties string.
     */
    public static extractProperties(
        content: string,
        format: "markdown" | "org" = "markdown"
    ): [string, Record<string, any>, string] {
        let resultContent = content;
        const properties: Record<string, any> = {};
        let rawPropertiesStr = "";

        // Remove org properties and accumulate raw strings
        resultContent = safeReplace(resultContent, ORG_PROPERTIES_REGEXP, (match) => {
            rawPropertiesStr += match;
            return "";
        });

        // Extract and remove markdown properties
        resultContent = safeReplace(resultContent, MD_PROPERTIES_REGEXP, (match) => {
            const [key, value] = match.split("::");
            if (key && value) {
                properties[key.trim()] = value.trim();
            }
            rawPropertiesStr += match;
            return "";
        });

        // Ensure rawPropertiesStr ends with newline if not empty
        if (rawPropertiesStr && !rawPropertiesStr.endsWith("\n")) {
            rawPropertiesStr += "\n";
        }

        return [resultContent, properties, rawPropertiesStr];
    }

    /**
     * Normalizes page embeds to use IDs instead of page names.
     * Example: {{embed [[My Page]]}} → {{embed [[page-id]]}}
     */
    private static async normalizePageEmbeds(content: string): Promise<string> {
        return await safeReplaceAsync(
            content,
            LOGSEQ_EMBDED_PAGE_REGEXP,
            async (match, pageName) => {
                try {
                    const page = await LogseqContentPreprocessor.getPage(pageName);
                    if (page) {
                        const pageId = getIDFromPage(page);
                        if (pageId) {
                            return match.replace(pageName, String(pageId));
                        }
                    }
                } catch (_e) {
                    // Page not found, keep original
                }
                return match;
            }
        );
    }

    /**
     * Normalizes page references to use IDs instead of page names.
     * Also handles DB mode special case where [[uuid]] might be a block reference.
     * Example: [[My Page]] → [[page-id]]
     * DB mode: [[block-uuid]] → ((block-uuid))
     */
    private static async normalizePageReferences(
        content: string,
        format: "markdown" | "org"
    ): Promise<string> {
        return await safeReplaceAsync(content, LOGSEQ_PAGE_REF_REGEXP, async (_match, pageName) => {
            // Handle org mode special cases (images and URLs)
            if (format === "org") {
                const encodedName = encodeURI(pageName);
                if (encodedName.match(/\.(png|jpg|jpeg|bmp|tiff|gif|apng|svg|webp)(\?.*)?$/i)) {
                    return `![](${pageName})`; // This is actually an image
                }
                if (encodedName.match(/^(https?:\/\/)/i)) {
                    return pageName; // This is actually a web URL
                }
            }

            // DB mode special case: Check if [[uuid]] is actually a block reference
            if (await LogseqContentPreprocessor.checkCurrentIsDbGraph()) {
                if (pageName.length === 36) {
                    // Might be a UUID
                    const possibleBlock = await LogseqContentPreprocessor.getBlock(pageName);
                    if (possibleBlock) {
                        return `((${possibleBlock.uuid}))`; // Convert to block ref
                    }
                }
            }

            // Standard case: Convert page name to ID
            try {
                const page = await LogseqContentPreprocessor.getPage(pageName);
                if (page) {
                    const pageId = getIDFromPage(page);
                    if (pageId) {
                        return `[[${pageId}]]`;
                    }
                }
            } catch (_e) {
                // Page not found, keep original
            }

            return `[[${pageName}]]`;
        });
    }

    /**
     * Normalizes renamed page references to use IDs.
     * Example: [My Alias]([[My Page]]) → [My Alias]([[page-id]])
     */
    private static async normalizeRenamedPageReferences(content: string): Promise<string> {
        return await safeReplaceAsync(
            content,
            LOGSEQ_RENAMED_PAGE_REF_REGEXP,
            async (match, aliasContent, pageName) => {
                try {
                    const page = await LogseqContentPreprocessor.getPage(pageName);
                    if (page) {
                        const pageId = getIDFromPage(page);
                        if (pageId) {
                            return `[${aliasContent}]([[${pageId}]])`;
                        }
                    }
                } catch (_e) {
                    // Page not found, keep original
                }
                return match;
            }
        );
    }

    /**
     * Applies PDF annotation formatting based on properties.
     * Prepends visual indicators and page numbers to annotation content.
     */
    private static async applyPdfAnnotations(
        content: string,
        properties: Record<string, any>
    ): Promise<string> {
        // Normalize property names (support both camelCase and kebab-case)
        const lsType = properties["ls-type"] || properties["lsType"];
        const hlType = properties["hl-type"] || properties["hlType"];
        const hlPage = properties["hl-page"] || properties["hlPage"];
        const hlStamp = properties["hl-stamp"] || properties["hlStamp"];
        const hlColor = properties["hl-color"] || properties["hlColor"];

        // Color symbol mapping
        const annotationSymbolMap: Record<string, string> = {
            yellow: "🟡",
            green: "🟢",
            blue: "🔵",
            red: "🔴",
            purple: "🟣"
        };

        if (lsType === "annotation" && hlType === "area") {
            // Image annotation
            const blockUuid = properties["id"] || properties["nid"] || properties["uuid"];
            const block = await LogseqContentPreprocessor.getBlock(blockUuid);
            let hlsImgLoc = "error";

            try {
                if (_.get(block, [":logseq.property.pdf/hl-image", "id"])) {
                    // DB graphs
                    const assetBlock = await LogseqContentPreprocessor.getBlock(
                        _.get(block, [":logseq.property.pdf/hl-image", "id"])
                    );
                    if (assetBlock) {
                        hlsImgLoc = `../assets/${assetBlock.uuid}.${assetBlock.properties.type}?imageAnnotationBlockUUID=${blockUuid}`;
                    }
                } else {
                    // MD graphs
                    const page = await LogseqContentPreprocessor.getPage(
                        block?.page?.id as number | PageIdentity
                    );
                    if (page) {
                        hlsImgLoc = `../assets/${(getNameFromPage(page) ?? "").replace(
                            "hls__",
                            ""
                        )}/${hlPage}_${blockUuid}_${hlStamp}.png?imageAnnotationBlockUUID=${blockUuid}`;
                    }
                }

                const symbol = annotationSymbolMap[hlColor] || "📌";
                return `${symbol}**P${hlPage}** <div></div> ![](${hlsImgLoc})\n${content}`;
            } catch (_e) {}
        } else if (lsType === "annotation") {
            // Text annotation
            try {
                const symbol = annotationSymbolMap[hlColor] || "📌";
                return `${symbol}**P${hlPage}** ${content}`;
            } catch (_e) {}
        }

        return content;
    }

    private static restoreDbHeading(
        content: string,
        properties: Record<string, any>,
        normalizedTags: string[]
    ): string {
        const level = properties[":logseq.property/heading"];
        if (!/^[1-6]$/.test(level)) return content;

        const displayType = properties[":logseq.property.node/display-type"];
        const usesSpecialDisplay = ["code", "math", "quote"].some(
            (type) => displayType === type || normalizedTags.includes(type)
        );
        const isPdfAnnotation = (properties["ls-type"] || properties["lsType"]) === "annotation";
        if (usesSpecialDisplay || isPdfAnnotation) return content;

        const prefix = "#".repeat(Number(level));
        return content.replace(/^.*\S.*$/m, (line) => {
            const title = line.trimStart().replace(/^#{1,6}(?:[ \t]+|$)/, "");
            return `${prefix} ${title}`;
        });
    }

    /**
     * Applies backward compatibility transformations for DB mode.
     */
    private static async applyBackwardCompatibility(
        content: string,
        properties: Record<string, any>,
        format: "markdown" | "org"
    ): Promise<string> {
        let resultContent = content;

        const tagsStr = _.get(properties, "tags", "[]");
        let tags: string[] = [];
        try {
            tags = JSON.parse(tagsStr);
        } catch (_e) {}
        const normalizedTags = Array.isArray(tags)
            ? tags.map((tag) => tag.trim().toLowerCase())
            : [];

        // Restore the heading before prepending asset or embed markup.
        if (format === "markdown") {
            resultContent = LogseqContentPreprocessor.restoreDbHeading(
                resultContent,
                properties,
                normalizedTags
            );
        }

        // Asset backward compatibility
        const type = _.get(properties, "type", "");
        const uuid = _.get(properties, "uuid", "");

        if (normalizedTags.includes("asset") && !_.isEmpty(type) && !_.isEmpty(uuid)) {
            let assetMarkdown = `![](../assets/${uuid}.${type})`;

            // Add resize metadata if present
            const resizeMeta = _.get(properties, "resize-metadata");
            let resizeMetaObj: Record<string, any> = {};
            try {
                resizeMetaObj = JSON.parse(resizeMeta);
            } catch (_e) {}

            if (_.isPlainObject(resizeMetaObj)) {
                const width = _.get(resizeMetaObj, "width", 0);
                const height = _.get(resizeMetaObj, "height", 0);
                const metaParts: string[] = [];

                if (_.isNumber(width) && width > 0) {
                    metaParts.push(`:width "${width}"`);
                }
                if (_.isNumber(height) && height > 0) {
                    metaParts.push(`:height "${height}"`);
                }

                if (metaParts.length > 0) {
                    assetMarkdown += `{${metaParts.join(" ")}}`;
                }
            }

            resultContent = assetMarkdown + "\n" + resultContent;
        }

        // Node embed backward compatibility
        const link = _.get(properties, "link");
        const linkDBId = _.toInteger(link);

        if (linkDBId) {
            const block = await LogseqContentPreprocessor.getBlock(linkDBId as any);
            if (block) {
                const blockUUID = getUUIDFromBlock(block);
                if (blockUUID) {
                    resultContent = `{{embed ((${blockUUID}))}}` + "\n" + resultContent;
                }
            } else {
                const page = await LogseqContentPreprocessor.getPage(linkDBId as EntityID);
                if (page) {
                    const pageId = getIDFromPage(page);
                    if (pageId) {
                        resultContent = `{{embed [[${pageId}]]}}` + "\n" + resultContent;
                    }
                }
            }
        }

        // Code blocks backward compatibility
        const language = _.get(properties, "lang");
        if (normalizedTags.includes("code")) {
            resultContent = "```" + (language ? language : "") + "\n" + resultContent + "\n```";
        }

        // Math block backward compatibility
        if (normalizedTags.includes("math")) {
            resultContent = "$$" + resultContent + "$$";
        }

        // Quote block backward compatibility
        if (normalizedTags.includes("quote")) {
            resultContent = resultContent.replace(/^/gm, "> ");
        }

        return resultContent;
    }

    /**
     * Protected methods that can be overridden in proxy class for caching.
     */
    protected static async checkCurrentIsDbGraph(): Promise<boolean> {
        return await LogseqAppInfoFetcher.checkCurrentIsDbGraph();
    }

    protected static async getPage(srcPage: PageIdentity | EntityID) {
        return await LogseqPropertiesHelper.getPage(srcPage);
    }

    protected static async getBlock(srcBlock: string) {
        return await LogseqPropertiesHelper.getBlock(srcBlock);
    }
}

/**
 * Proxy version that uses cached LogseqProxy methods.
 * Use this when working within the sync system where caching is beneficial.
 */
export class LogseqContentPreprocessorProxy extends LogseqContentPreprocessor {
    protected static async checkCurrentIsDbGraph(): Promise<boolean> {
        return Boolean(await LogseqProxy.App.checkCurrentIsDbGraph());
    }

    protected static async getPage(srcPage: PageIdentity | EntityID) {
        return await LogseqProxy.Editor.getPage(srcPage);
    }

    protected static async getBlock(srcBlock: string) {
        return await LogseqProxy.Editor.getBlock(srcBlock);
    }

    // Private memoized implementation - accessed by event listener below
    private static readonly _preprocessMemoized = pMemoize(
        async (
            content: string,
            format: "markdown" | "org" = "markdown"
        ): Promise<PreprocessResult> => {
            return await LogseqContentPreprocessor.preprocess.call(
                LogseqContentPreprocessorProxy,
                content,
                format
            );
        },
        {cacheKey: (arguments_) => objectHashOptimized(arguments_)}
    );

    static async preprocess(
        content: string,
        format: "markdown" | "org" = "markdown"
    ): Promise<PreprocessResult> {
        return await LogseqContentPreprocessorProxy._preprocessMemoized(content, format);
    }
}

if (typeof window !== "undefined") {
    WindowParentBridge.addEventListener("syncLogseqToAnkiComplete", () => {
        pMemoizeClear((LogseqContentPreprocessorProxy as any)._preprocessMemoized);
    });
}
