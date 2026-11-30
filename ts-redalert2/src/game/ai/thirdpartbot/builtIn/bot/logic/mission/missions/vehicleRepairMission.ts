import { ObjectType, OrderType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, releaseUnits, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { isFiringBurst } from "./squads/tacticalTargeting";

const REPAIRABLE_COMBAT_VEHICLES = new Set([
    "MTNK",
    "HTNK",
    "APOC",
    "SREF",
    "MGTK",
    "TTNK",
    "TNKD",
]);

const HIGH_VALUE_VEHICLES = new Set(["APOC", "SREF", "MGTK", "TTNK", "TNKD"]);

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

/**
 * Protracted-war attrition preservation loop (`VehicleRepairMission`):
 * Pulls heavily damaged combat vehicles (especially Veteran/Elite and T3 Prism/Mirage/Apocalypse tanks)
 * back to a safe, powered Service Depot (`GADEPT` / `NADEPT`), heals them to full HP via `OrderType.Dock`,
 * and immediately returns them to `FieldArmyMission`.
 * Strictly caps concurrent patients per depot to prevent traffic jams and never strips the last defenders.
 */
export class VehicleRepairMission extends Mission {
    private patientSince = new Map<number, number>();
    private lastDockOrder = new Map<number, { depotId: number; tick: number }>();

    constructor(logger: DebugLogger) {
        super("vehicleRepair", logger);
    }

    getPriority(): number {
        return 82;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "service depot veteran tank repair cycle";
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, actionBatcher } = context;
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(player.name);

        const currentPatients = this.getUnits(game).filter(
            (u) => u.hitPoints > 0 && !u.isWarpedOut && (u.type as any) === ObjectType.Vehicle,
        );
        const liveSet = new Set(currentPatients.map((u) => u.id));
        for (const id of this.patientSince.keys()) {
            if (!liveSet.has(id)) {
                this.patientSince.delete(id);
                this.lastDockOrder.delete(id);
            }
        }

        const enemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

        const depots = game
            .getVisibleUnits(player.name, "self", (r) => r.name === "GADEPT" || r.name === "NADEPT")
            .map((id) => game.getUnitData(id))
            .filter(
                (d): d is UnitData =>
                    !!d &&
                    d.hitPoints > 0 &&
                    !enemies.some(
                        (e) =>
                            e.rules.isSelectableCombatant &&
                            !e.rules.harvester &&
                            posOf(e).distanceTo(posOf(d)) <= 14,
                    ),
            );

        const canOperateDepot =
            depots.length > 0 && !playerData.power?.isLowPower && playerData.credits >= 80;

        // Release healed patients, or abort if depot is gone / unpowered / out of funds / timed out
        const toRelease: number[] = [];
        for (const patient of currentPatients) {
            if (!this.patientSince.has(patient.id)) {
                this.patientSince.set(patient.id, tick);
            }
            const startedAt = this.patientSince.get(patient.id)!;
            const healed = patient.hitPoints >= patient.maxHitPoints * 0.92;
            const timedOut = tick - startedAt > 900;
            if (!canOperateDepot || healed || timedOut) {
                toRelease.push(patient.id);
                this.patientSince.delete(patient.id);
                this.lastDockOrder.delete(patient.id);
            }
        }
        if (toRelease.length > 0) {
            return releaseUnits(toRelease);
        }

        if (!canOperateDepot) return noop();

        // Issue Dock orders to active patients without interrupting ongoing docking/repairing
        for (const patient of currentPatients) {
            if (isFiringBurst(patient)) continue;
            const nearestDepot = [...depots].sort(
                (a, b) => posOf(a).distanceTo(posOf(patient)) - posOf(b).distanceTo(posOf(patient)) || a.id - b.id,
            )[0];
            if (!nearestDepot) continue;
            const prev = this.lastDockOrder.get(patient.id);
            const dist = posOf(patient).distanceTo(posOf(nearestDepot));
            // Once docked on the pad (dist <= 2), UnitRepairTrait ticks automatically; do not re-order!
            if (!prev || prev.depotId !== nearestDepot.id || (dist > 2.5 && patient.isIdle && tick >= prev.tick + 45)) {
                actionBatcher.push(BatchableAction.toTargetId(patient.id, OrderType.Dock, nearestDepot.id));
                this.lastDockOrder.set(patient.id, { depotId: nearestDepot.id, tick });
            }
        }

        // Claim at most 2 concurrent wounded vehicles per depot so tanks never queue-jam
        const maxConcurrent = Math.min(2, depots.length * 2);
        if (currentPatients.length >= maxConcurrent || playerData.credits < 180) {
            return noop();
        }

        const allOwnCombatVehicles = game
            .getVisibleUnits(player.name, "self", (r) => REPAIRABLE_COMBAT_VEHICLES.has(r.name))
            .map((id) => game.getUnitData(id))
            .filter(
                (u): u is UnitData =>
                    !!u && u.hitPoints > 0 && !u.isWarpedOut && u.zone !== ZoneType.Air && u.canMove,
            );

        // Keep at least 4 healthy combat vehicles on the field before pulling a tank off the line
        const healthyFieldVehicles = allOwnCombatVehicles.filter(
            (u) => !liveSet.has(u.id) && u.hitPoints >= u.maxHitPoints * 0.5,
        );
        if (healthyFieldVehicles.length < 4) {
            return noop();
        }

        const candidates = allOwnCombatVehicles
            .filter((u) => {
                if (liveSet.has(u.id)) return false;
                const isHighValue = (u.veteranLevel ?? 0) >= 1 || HIGH_VALUE_VEHICLES.has(u.name);
                const threshold = isHighValue ? 0.45 : 0.34;
                if (u.hitPoints >= u.maxHitPoints * threshold) return false;
                // Only repair vehicles already near home/depot (<= 18 tiles) — never yank frontline attacking tanks 40 tiles back!
                const minDepotDist = Math.min(...depots.map((d) => posOf(d).distanceTo(posOf(u))));
                return minDepotDist <= 18;
            })
            .sort((a, b) => {
                const aScore =
                    ((a.veteranLevel ?? 0) * 40 + (HIGH_VALUE_VEHICLES.has(a.name) ? 35 : 0)) -
                    (a.hitPoints / Math.max(1, a.maxHitPoints)) * 50;
                const bScore =
                    ((b.veteranLevel ?? 0) * 40 + (HIGH_VALUE_VEHICLES.has(b.name) ? 35 : 0)) -
                    (b.hitPoints / Math.max(1, b.maxHitPoints)) * 50;
                return bScore - aScore || a.id - b.id;
            });

        if (candidates.length > 0) {
            const slots = maxConcurrent - currentPatients.length;
            return requestSpecificUnits(
                candidates.slice(0, slots).map((u) => u.id),
                this.getPriority(),
            );
        }

        return noop();
    }
}

export function ensureVehicleRepair(
    context: SupabotContext,
    missions: MissionController,
    logger: DebugLogger,
): void {
    if (context.difficulty === "brutal") {
        missions.addMission(new VehicleRepairMission(logger));
    }
}
