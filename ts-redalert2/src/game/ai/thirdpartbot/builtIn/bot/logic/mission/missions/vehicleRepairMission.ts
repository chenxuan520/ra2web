import { ObjectType, OrderType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, releaseUnits, requestSpecificUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { isFiringBurst } from "./squads/tacticalTargeting";
import { isVehicleParasiteInfested, updateParasiteWatch } from "../../common/parasiteCure";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";

const REPAIRABLE_COMBAT_VEHICLES = new Set([
    "MTNK",
    "HTNK",
    "APOC",
    "SREF",
    "MGTK",
    "TTNK",
    "TNKD",
    "HARV",
    "CMIN",
]);

const HIGH_VALUE_VEHICLES = new Set(["APOC", "SREF", "MGTK", "TTNK", "TNKD", "HARV", "CMIN"]);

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
    private wasInfestedPatient = new Set<number>();
    private lastDockOrder = new Map<number, { depotId: number; tick: number }>();
    private medicIfvId: number | null = null;
    private lastMedicOrderTick = -Infinity;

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
        const infestedSet = updateParasiteWatch(game, player.name);

        const allMissionUnits = this.getUnits(game).filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        const ownEngineers = allMissionUnits.filter((u) => u.name === "ENGINEER");

        // Maintain optional Allied Mobile Repair IFV (`FV + ENGINEER` -> `weapon.damage < 0` heals & cures spiders for $0!)
        let medicIfv =
            this.medicIfvId !== null
                ? allMissionUnits.find((u) => u.id === this.medicIfvId && u.name === "FV") ?? null
                : null;
        if (this.medicIfvId !== null && !medicIfv) {
            this.medicIfvId = null;
        }
        if (!medicIfv && ownEngineers.length > 0) {
            const candidateFv = allMissionUnits.find((u) => u.name === "FV");
            if (candidateFv) {
                medicIfv = candidateFv;
                this.medicIfvId = candidateFv.id;
            }
        }

        const currentPatients = allMissionUnits.filter(
            (u) => (u.type as any) === ObjectType.Vehicle && u.id !== this.medicIfvId,
        );
        const liveSet = new Set(currentPatients.map((u) => u.id));
        for (const id of this.patientSince.keys()) {
            if (!liveSet.has(id)) {
                this.patientSince.delete(id);
                this.wasInfestedPatient.delete(id);
                this.lastDockOrder.delete(id);
            }
        }

        const enemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

        const allOwnCombatVehicles = game
            .getVisibleUnits(player.name, "self", (r) => REPAIRABLE_COMBAT_VEHICLES.has(r.name))
            .map((id) => game.getUnitData(id))
            .filter(
                (u): u is UnitData =>
                    !!u && u.hitPoints > 0 && !u.isWarpedOut && u.zone !== ZoneType.Air && u.canMove,
            );

        // Operate Allied Mobile Repair IFV (`FV + ENGINEER`) if present!
        if (medicIfv) {
            const isLoadedRepairIfv = (medicIfv.primaryWeapon?.damage ?? 1) < 0;
            if (!isLoadedRepairIfv && ownEngineers.length > 0) {
                if (tick >= this.lastMedicOrderTick + 24) {
                    actionBatcher.push(
                        BatchableAction.toTargetId(ownEngineers[0].id, OrderType.EnterTransport, medicIfv.id),
                    );
                    this.lastMedicOrderTick = tick;
                }
            } else if (isLoadedRepairIfv && tick >= this.lastMedicOrderTick + 18) {
                const medicPos = posOf(medicIfv);
                const urgentPatient = allOwnCombatVehicles
                    .filter(
                        (u) =>
                            u.id !== medicIfv!.id &&
                            (infestedSet.has(u.id) || u.hitPoints < u.maxHitPoints * 0.82) &&
                            posOf(u).distanceTo(medicPos) <= 18 &&
                            !enemies.some((e) => e.rules.isSelectableCombatant && posOf(e).distanceTo(posOf(u)) <= 7),
                    )
                    .sort((a, b) => {
                        const aInf = infestedSet.has(a.id) ? 1 : 0;
                        const bInf = infestedSet.has(b.id) ? 1 : 0;
                        if (aInf !== bInf) return bInf - aInf;
                        return a.hitPoints / a.maxHitPoints - b.hitPoints / b.maxHitPoints || a.id - b.id;
                    })[0];
                if (urgentPatient) {
                    // `AttackOrder` with negative-damage weapon (`RepairBullet`) repairs friendly vehicle & destroys `DRON`!
                    actionBatcher.push(BatchableAction.toTargetId(medicIfv.id, OrderType.Attack, urgentPatient.id));
                    this.lastMedicOrderTick = tick;
                } else {
                    const tanks = allOwnCombatVehicles.filter(
                        (u) => !u.rules.harvester && u.id !== medicIfv!.id,
                    );
                    if (tanks.length >= 3) {
                        const cx = tanks.reduce((s, t) => s + t.tile.rx, 0) / tanks.length;
                        const cy = tanks.reduce((s, t) => s + t.tile.ry, 0) / tanks.length;
                        const home = playerData.startLocation ?? new Vector2(cx, cy);
                        const dir = home.clone().sub(new Vector2(cx, cy));
                        if (dir.length() > 1) dir.multiplyScalar(4 / dir.length());
                        const followPt = new Vector2(Math.round(cx + dir.x), Math.round(cy + dir.y));
                        if (medicPos.distanceTo(followPt) > 5) {
                            actionBatcher.push(BatchableAction.toPoint(medicIfv.id, OrderType.Move, followPt));
                            this.lastMedicOrderTick = tick;
                        }
                    }
                }
            }
        }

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
            depots.length > 0 && !playerData.power?.isLowPower && playerData.credits >= 50;

        // Release healed / spider-cured patients, or abort if depot is gone / unpowered / out of funds / timed out
        const toRelease: number[] = [];
        for (const patient of currentPatients) {
            if (!this.patientSince.has(patient.id)) {
                this.patientSince.set(patient.id, tick);
                if (infestedSet.has(patient.id)) this.wasInfestedPatient.add(patient.id);
            }
            const startedAt = this.patientSince.get(patient.id)!;
            const spiderCuredFastRelease =
                this.wasInfestedPatient.has(patient.id) &&
                !infestedSet.has(patient.id) &&
                patient.hitPoints >= patient.maxHitPoints * 0.72;
            const healed = patient.hitPoints >= patient.maxHitPoints * 0.92 || spiderCuredFastRelease;
            const timedOut = tick - startedAt > 900;
            if (!canOperateDepot || healed || timedOut) {
                toRelease.push(patient.id);
                this.patientSince.delete(patient.id);
                this.wasInfestedPatient.delete(patient.id);
                this.lastDockOrder.delete(patient.id);
            }
        }
        if (toRelease.length > 0) {
            return releaseUnits(toRelease);
        }

        if (canOperateDepot) {
            // Issue Dock orders to active patients without interrupting ongoing docking/repairing
            for (const patient of currentPatients) {
                if (isFiringBurst(patient)) continue;
                const nearestDepot = [...depots].sort(
                    (a, b) => posOf(a).distanceTo(posOf(patient)) - posOf(b).distanceTo(posOf(patient)) || a.id - b.id,
                )[0];
                if (!nearestDepot) continue;
                const prev = this.lastDockOrder.get(patient.id);
                const dist = posOf(patient).distanceTo(posOf(nearestDepot));
                if (!prev || prev.depotId !== nearestDepot.id || (dist > 2.5 && patient.isIdle && tick >= prev.tick + 45)) {
                    actionBatcher.push(BatchableAction.toTargetId(patient.id, OrderType.Dock, nearestDepot.id));
                    this.lastDockOrder.set(patient.id, { depotId: nearestDepot.id, tick });
                }
            }

            // 1. URGENT SPIDER-INFESTED VEHICLE RESCUE (`priority 98` — includes HARV/CMIN & tanks up to 36 tiles!)
            const infestedCandidates = allOwnCombatVehicles
                .filter((u) => {
                    if (liveSet.has(u.id) || !infestedSet.has(u.id)) return false;
                    // Allied CMIN cures itself via 1-frame Refinery teleport unless right next to depot!
                    if (u.name === "CMIN") {
                        const d = Math.min(...depots.map((dep) => posOf(dep).distanceTo(posOf(u))));
                        return d <= 10;
                    }
                    const minDepotDist = Math.min(...depots.map((dep) => posOf(dep).distanceTo(posOf(u))));
                    return minDepotDist <= 38;
                })
                .sort((a, b) => (b.rules.cost ?? 0) - (a.rules.cost ?? 0) || a.id - b.id);

            if (infestedCandidates.length > 0 && currentPatients.length < Math.max(2, depots.length * 2)) {
                return requestSpecificUnits([infestedCandidates[0].id], 98);
            }

            // 2. Normal peacetime veteran/T3/harvester depot repair (`<= 2` concurrent patients, `<= 18` tiles)
            const maxConcurrent = Math.min(2, depots.length * 2);
            if (currentPatients.length < maxConcurrent && playerData.credits >= 180) {
                const healthyFieldVehicles = allOwnCombatVehicles.filter(
                    (u) => !u.rules.harvester && !liveSet.has(u.id) && u.hitPoints >= u.maxHitPoints * 0.5,
                );
                if (healthyFieldVehicles.length >= 4) {
                    const candidates = allOwnCombatVehicles
                        .filter((u) => {
                            if (liveSet.has(u.id) || u.name === "CMIN") return false;
                            if (u.name === "HARV") {
                                const minD = Math.min(...depots.map((d) => posOf(d).distanceTo(posOf(u))));
                                return u.hitPoints < u.maxHitPoints * 0.4 && minD <= 15;
                            }
                            const isHighValue = (u.veteranLevel ?? 0) >= 1 || HIGH_VALUE_VEHICLES.has(u.name);
                            const threshold = isHighValue ? 0.45 : 0.34;
                            if (u.hitPoints >= u.maxHitPoints * threshold) return false;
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
                }
            }
        }

        // 3. Late-Game Allied Mobile Combat Repair IFV (`1 FV + 1 ENGINEER`, after early/mid Heist window >= 12600!)
        if (
            !isSovietCountry(playerData.country?.name) &&
            !medicIfv &&
            tick >= 12600 &&
            playerData.credits >= 2000
        ) {
            const factories = game.getVisibleUnits(player.name, "self", (r) => r.weaponsFactory).length;
            const refineries = game.getVisibleUnits(player.name, "self", (r) => r.refinery).length;
            const coreTanks = allOwnCombatVehicles.filter((u) => !u.rules.harvester && u.name !== "FV").length;
            const available = player.production.getAvailableObjects();
            const canBuildPair =
                available.some((r) => r.name === "FV") && available.some((r) => r.name === "ENGINEER");
            if (factories >= 2 && refineries >= 2 && coreTanks >= 7 && canBuildPair) {
                const need: Record<string, number> = {};
                if (!allMissionUnits.some((u) => u.name === "FV")) need["FV"] = 58;
                if (ownEngineers.length === 0) need["ENGINEER"] = 58;
                if (Object.keys(need).length > 0) {
                    return requestUnits(need);
                }
            }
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
