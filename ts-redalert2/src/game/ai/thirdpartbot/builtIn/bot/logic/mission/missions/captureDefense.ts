import { BuildStatus } from "@/game/gameobject/Building";
import { UnitData, ZoneType } from "../../../../game-api";
import { isObservedLivingUnit } from "../../common/observedUnit";

const CAPTURE_WARNING_DISTANCE = 4; // Tiles from the building's footprint.

export function getCaptureThreats(visibleEnemies: readonly (UnitData | undefined)[], anchors: readonly UnitData[]): UnitData[] {
    return visibleEnemies.filter(isObservedLivingUnit).filter(unit =>
        unit.rules.engineer && unit.zone === ZoneType.Ground && !unit.onBridge &&
        anchors.some(anchor => {
            if (!isObservedLivingUnit(anchor) || !anchor.rules.capturable || !anchor.foundation ||
                !(anchor.rules.constructionYard || anchor.rules.weaponsFactory)) return false;
            const dx = Math.max(anchor.tile.rx - unit.tile.rx, unit.tile.rx - anchor.tile.rx - anchor.foundation.width + 1, 0);
            const dy = Math.max(anchor.tile.ry - unit.tile.ry, unit.tile.ry - anchor.tile.ry - anchor.foundation.height + 1, 0);
            return dx * dx + dy * dy <= CAPTURE_WARNING_DISTANCE ** 2;
        })).sort((a, b) => a.id - b.id);
}

export function getCriticalFactoryCaptureThreats(visibleEnemies: readonly UnitData[], anchors: readonly UnitData[]): UnitData[] {
    const factories = anchors.filter(unit => isObservedLivingUnit(unit) && unit.rules.weaponsFactory &&
        Number(unit.buildStatus) === BuildStatus.Ready);
    if (factories.length !== 1) return [];
    const [factory] = factories;
    return getCaptureThreats(visibleEnemies, factories).filter(unit => unit.tile.z === factory.tile.z);
}
