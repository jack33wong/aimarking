/**
 * ZoneUtils: The Single Source of Truth for Zone Lookup Logic.
 * eliminating the "Split-Brain" problem between Executor and Enrichment services.
 */

export interface SemanticZone {
    startY: number;
    endY: number;
    pageIndex: number;
    x?: number;
    width?: number; // NEW: The physical width of the zone
    label?: string; // Optional label for debugging
    headerBlockId?: string; // NEW: The ID of the question label block
}

export type SemanticZoneMap = Record<string, SemanticZone[]>;

export class ZoneUtils {

    /**
     * Standardizes label strings for comparison.
     * e.g., "(10)(b)(i)" -> "10bi", "Q1" -> "1"
     */
    static normalizeLabel(label: string): string {
        if (!label) return "";
        return label
            .toLowerCase()
            .replace(/[\(\)\s\[\]]/g, '') // Remove brackets, parens, spaces
            .replace(/^q/, '');           // Remove leading 'q' if present (e.g. q1 -> 1)
    }

    /**
     * Extracts the base question number, preserving any section/pack scope prefix ("P4-", "S2-", "P1·").
     * e.g. "10a" -> "10", "12(b)" -> "12", "P4-2a" -> "P4-2", "S2-4(b)" -> "S2-4"
     */
    static getBaseNumber(label: string): string {
        const normalized = this.normalizeLabel(label);
        const scopedMatch = normalized.match(/^([ps]\d+[·\-])q?(\d+)/i);
        if (scopedMatch) {
            return `${scopedMatch[1].toUpperCase()}${scopedMatch[2].replace(/^0+(?=\d)/, '')}`;
        }
        return normalized.match(/^\d+/)?.[0] || "";
    }

    /**
     * Finds the correct zone for a given sub-question label.
     * Implements "Container Matching" to handle partial labels (e.g., "bi" -> "10bi").
     * @param subQuestionLabel - The label from the AI (e.g., "bi", "a", "10bi")
     * @param zoneMap - The master map of physical zones
     * @param questionPrefix - Optional prefix to restrict search (e.g., "11")
     * @param pageIndex - Optional pageIndex to prioritize
     * @returns The best matching zone, or null if not found.
     */
    static findMatchingZone(
        subQuestionLabel: string,
        zoneMap: SemanticZoneMap,
        questionPrefix?: string,
        pageIndex?: number
    ): SemanticZone | null {
        const matches = this.findAllMatchingZones(subQuestionLabel, zoneMap, questionPrefix, pageIndex);
        return matches.length > 0 ? matches[0] : null;
    }

    /**
     * Finds ALL correct zones for a given sub-question label (useful for questions spanning pages).
     */
    static findAllMatchingZones(
        subQuestionLabel: string,
        zoneMap: SemanticZoneMap,
        questionPrefix?: string,
        pageIndex?: number
    ): SemanticZone[] {
        if (!subQuestionLabel || !zoneMap) return [];

        const target = this.normalizeLabel(subQuestionLabel); // e.g. "bi", "s2-1"
        const normalizedPrefix = questionPrefix ? this.normalizeLabel(questionPrefix) : "";
        const extractScope = (s: string): string => s.match(/^([ps]\d+[·\-])/i)?.[1]?.toLowerCase() || "";
        const effectiveTargetScope = extractScope(normalizedPrefix) || extractScope(target);
        const allKeys = Object.keys(zoneMap);

        // 1. Sort keys by length (Descending)
        // CRITICAL: We must check "10bii" before "10bi" to prevent "ii" matching the wrong container.
        const sortedKeys = allKeys.sort((a, b) => b.length - a.length);

        let bestMatchKey = "";

        for (const key of sortedKeys) {
            const normalizedKey = this.normalizeLabel(key); // e.g. "10bi", "s2-1"

            // Scope isolation: unscoped "1" must NEVER match scoped "S2-1" via endsWith("1"), and vice versa
            if (extractScope(normalizedKey) !== effectiveTargetScope) {
                continue;
            }

            if (normalizedPrefix && !normalizedKey.startsWith(normalizedPrefix)) {
                continue;
            }

            const isMatch = normalizedKey === target ||
                normalizedKey.endsWith(target) ||
                target.endsWith(normalizedKey);

            if (isMatch) {
                bestMatchKey = key;
                break; // Stop at the first (longest) valid match
            }
        }

        // 🛡️ [GROUPED-FALLBACK]: If no exact match (3a -> 3a, P4-2a -> P4-2a), try base-number match (3a -> 3, P4-2a -> P4-2)
        // This ensures "Iron Dome" protection is triggered for A-Level consolidated zones.
        if (!bestMatchKey) {
            const targetBase = this.normalizeLabel(this.getBaseNumber(normalizedPrefix || target));
            if (targetBase) {
                for (const key of sortedKeys) {
                    const normalizedKey = this.normalizeLabel(key);
                    if (normalizedKey === targetBase) {
                        bestMatchKey = key;
                        break;
                    }
                }
            }
        }

        if (bestMatchKey && zoneMap[bestMatchKey]?.length > 0) {
            const zones = zoneMap[bestMatchKey];

            // 🛡️ [PAGE-PRIORITY]: If a specific page is requested, prioritize zones on that page.
            if (pageIndex !== undefined) {
                const onPage = zones.filter(z => z.pageIndex === pageIndex);
                if (onPage.length > 0) return onPage;
            }

            return zones;
        }

        return [];
    }

    /**
     * Helper to determine if a Y-coordinate is legally inside a zone.
     * Includes a standard tolerance buffer (default 5%).
     */
    static isPointInZone(y: number, zone: SemanticZone, tolerancePercent: number = 0.05): boolean {
        const height = zone.endY - zone.startY;
        const buffer = height * tolerancePercent;

        // Allow point to be slightly above or slightly below the strict lines
        return y >= (zone.startY - buffer) && y <= (zone.endY + buffer);
    }

    /**
     * MASTER CLAMP: Ensures a bounding box is physically inside its Semantic Zone.
     * Handles both X and Y axes.
     * @param box - The pixel box {x, y, width, height}
     * @param zone - The SemanticZone to clamp to
     * @param paddingPercent - The internal safe margin (default 5%)
     */
    static clampToZone(
        box: { x: number, y: number, width: number, height: number },
        zone: SemanticZone,
        paddingPercent: number = 0.05
    ): { x: number, y: number } {
        const zoneHeight = (zone.endY - zone.startY);
        const yPadding = Math.min(30, Math.round(zoneHeight * paddingPercent));

        // Horizontal clamping (User Request: Same margin for X,Y)
        const zoneStartX = zone.x ?? 0;
        const zoneWidth = (zone as any).width ?? 2000;
        const zoneEndX = zoneStartX + zoneWidth;
        const xPadding = Math.min(30, Math.round(zoneWidth * paddingPercent));

        let x = box.x;
        let y = box.y;

        const originalX = x;
        const originalY = y;

        // Vertical Clamping
        let yTriggered = false;
        if (y < zone.startY + yPadding) {
            y = zone.startY + yPadding;
            yTriggered = true;
        } else if (y + box.height > zone.endY - yPadding) {
            y = Math.max(zone.startY + yPadding, zone.endY - box.height - yPadding);
            yTriggered = true;
        }

        // Horizontal Clamping
        let xTriggered = false;
        if (x < zoneStartX + xPadding) {
            x = zoneStartX + xPadding;
            xTriggered = true;
        } else if (x + box.width > zoneEndX - xPadding) {
            x = Math.max(zoneStartX + xPadding, zoneEndX - box.width - xPadding);
            xTriggered = true;
        }

        console.log(`🛡️ [ZONE-CLAMP][${zone.label || 'Unknown'}] P${zone.pageIndex}`);
        console.log(`   👉 Input:  (${Math.round(originalX)}, ${Math.round(originalY)})`);
        console.log(`   🎯 Target: Y[${zone.startY}-${zone.endY}] Padding:${yPadding} | X[${zoneStartX}-${zoneEndX}] Padding:${xPadding}`);

        if (xTriggered || yTriggered) {
            console.log(`   ✅ CLAMPED: (${Math.round(originalX)}, ${Math.round(originalY)}) -> (${Math.round(x)}, ${Math.round(y)})`);
        } else {
            console.log(`   ⏭️ NO CLAMP NEEDED (Within bounds)`);
        }

        return { x, y };
    }
}