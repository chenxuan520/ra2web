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
import { DesolatorTactics } from "./squads/desolatorTactics";
import { canHealWithCurrentWeapon, getReachableParasiteDepot } from "./squads/infectionResponse";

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

const MEDIC_INTERVAL = 18;
const isConfirmedArmorPatient = (unit: UnitData) => unit.hasActiveParasite === true &&
    unit.zone === ZoneType.Ground && !unit.onBridge && !unit.rules.harvester;
const loadedMedic = (unit: UnitData) => unit.name === "FV" && unit.primaryWeapon?.rules?.damage < 0;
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
    private sniperIfvId: number | null = null;
    private lastSniperOrderTick = -Infinity;
    private exactMedicOrder?: { medicId: number; targetId: number; tick: number };
    private readonly radiation = new DesolatorTactics();

    constructor(logger: DebugLogger, private readonly controller?: MissionController) {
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

    /** Selected and actually ordered repair, only while its exact own target remains reachable. */
    getPendingParasiteRepairTarget(context: MissionContext): number | undefined {
        const order = this.exactMedicOrder;
        if (!order || !this.isActive() || !this.getUnitIds().includes(order.medicId)) return;
        const { game, player } = context;
        const medic = game.getUnitData(order.medicId);
        const patient = game.getUnitData(order.targetId);
        const justOrdered = game.getCurrentTick() === order.tick;
        const underway = medic && !medic.isIdle && game.getCurrentTick() - order.tick < MEDIC_INTERVAL &&
            (isFiringBurst(medic) || (medic.primaryWeapon?.cooldownTicks ?? 0) > 0);
        if ((justOrdered || underway) && isObservedLivingUnit(medic) && loadedMedic(medic) &&
            medic.owner === player.name && medic.canMove && medic.hasActiveParasite !== true &&
            isObservedLivingUnit(patient) && patient.owner === player.name && isConfirmedArmorPatient(patient) &&
            canHealWithCurrentWeapon(game, player.name, medic, patient, !justOrdered)) return patient.id;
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
        if (!medicIfv) {
            const candidateFv = allMissionUnits.find(loadedMedic) ??
                (ownEngineers.length > 0 ? allMissionUnits.find(u => u.name === "FV") : undefined);
            if (candidateFv) {
                medicIfv = candidateFv;
                this.medicIfvId = candidateFv.id;
            }
        }

        const currentPatients = allMissionUnits.filter(
            (u) => (u.type as any) === ObjectType.Vehicle && u.id !== this.medicIfvId && u.id !== this.sniperIfvId,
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

        const pendingRepair = this.getPendingParasiteRepairTarget(context);
        if (pendingRepair === undefined) this.exactMedicOrder = undefined;
        const medicTargetIsSafe = (target: UnitData) => !enemies.some(enemy =>
            enemy.rules.isSelectableCombatant && posOf(enemy).distanceTo(posOf(target)) <= 7);
        // Only an actual ready repair weapon receives an exact field target.
        const exactMedicTarget = medicIfv && loadedMedic(medicIfv) && medicIfv.owner === player.name && medicIfv.canMove &&
            medicIfv.hasActiveParasite !== true && !isFiringBurst(medicIfv) && pendingRepair === undefined
            ? allOwnCombatVehicles.filter(patient => patient.id !== medicIfv.id && isConfirmedArmorPatient(patient) &&
                medicTargetIsSafe(patient) && canHealWithCurrentWeapon(game, player.name, medicIfv, patient))
                .sort((a, b) => a.hitPoints / a.maxHitPoints - b.hitPoints / b.maxHitPoints || a.id - b.id)[0]
            : undefined;
        if (medicIfv && exactMedicTarget) {
            actionBatcher.push(BatchableAction.toTargetId(medicIfv.id, OrderType.Attack, exactMedicTarget.id));
            this.exactMedicOrder = { medicId: medicIfv.id, targetId: exactMedicTarget.id, tick };
            this.lastMedicOrderTick = tick;
        } else if (medicIfv && pendingRepair === undefined) {
            const isLoadedRepairIfv = loadedMedic(medicIfv);
            if (!isLoadedRepairIfv && ownEngineers.length > 0) {
                if (tick >= this.lastMedicOrderTick + 24) {
                    actionBatcher.push(
                        BatchableAction.toTargetId(ownEngineers[0].id, OrderType.EnterTransport, medicIfv.id),
                    );
                    this.lastMedicOrderTick = tick;
                }
            } else if (isLoadedRepairIfv && tick >= this.lastMedicOrderTick + MEDIC_INTERVAL) {
                const medicPos = posOf(medicIfv);
                const urgentPatient = allOwnCombatVehicles
                    .filter(
                        (u) =>
                            u.id !== medicIfv!.id && !isConfirmedArmorPatient(u) &&
                            (infestedSet.has(u.id) || u.hitPoints < u.maxHitPoints * 0.82) &&
                            posOf(u).distanceTo(medicPos) <= 18 && medicTargetIsSafe(u),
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

        const medicPatient = this.getPendingParasiteRepairTarget(context);
        const confirmedRequests = allOwnCombatVehicles.filter(unit =>
            isConfirmedArmorPatient(unit) && !liveSet.has(unit.id) && unit.id !== medicPatient);
        const assigned = confirmedRequests.length && new Set(this.controller?.getMissions().flatMap(mission => mission.getUnitIds()));
        const freeConfirmed = assigned ? confirmedRequests.filter(unit => !assigned.has(unit.id)) : confirmedRequests;
        if (freeConfirmed.length || currentPatients.some(isConfirmedArmorPatient)) this.radiation.observe(context, allOwnCombatVehicles);
        const reachableDepot = (patient: UnitData) => getReachableParasiteDepot(game, playerData, patient,
            enemies, allOwnCombatVehicles, point => this.radiation.isSafeMove(patient, point), true);
        const exactDepots = new Map<number, UnitData>();
        // Release healed patients or those without a timely cure.
        const toRelease: number[] = [];
        for (const patient of currentPatients) {
            if (!this.patientSince.has(patient.id)) {
                this.patientSince.set(patient.id, tick);
                if (infestedSet.has(patient.id) || isConfirmedArmorPatient(patient)) this.wasInfestedPatient.add(patient.id);
            }
            const startedAt = this.patientSince.get(patient.id)!;
            const spiderCuredFastRelease =
                this.wasInfestedPatient.has(patient.id) &&
                !infestedSet.has(patient.id) &&
                patient.hitPoints >= patient.maxHitPoints * 0.72;
            const confirmed = isConfirmedArmorPatient(patient);
            const attending = patient.id === medicPatient;
            const exactDepot = confirmed && !attending ? reachableDepot(patient) : undefined;
            if (exactDepot) exactDepots.set(patient.id, exactDepot);
            const healed = !confirmed && (patient.hitPoints >= patient.maxHitPoints * 0.92 || spiderCuredFastRelease);
            const timedOut = tick - startedAt > 900;
            const canRepair = confirmed ? attending || !!exactDepot : canOperateDepot;
            if (!canRepair || healed || timedOut) {
                if (confirmed && this.lastDockOrder.has(patient.id) && !patient.isIdle && !isFiringBurst(patient)) {
                    actionBatcher.push(BatchableAction.noTarget(patient.id, OrderType.Stop));
                }
                toRelease.push(patient.id);
                this.patientSince.delete(patient.id);
                this.wasInfestedPatient.delete(patient.id);
                this.lastDockOrder.delete(patient.id);
            }
        }
        if (toRelease.length > 0) {
            return releaseUnits(toRelease);
        }

        for (const patient of currentPatients) {
            if (isFiringBurst(patient)) continue;
            if (patient.id === medicPatient) {
                if (this.lastDockOrder.delete(patient.id) && !patient.isIdle) {
                    actionBatcher.push(BatchableAction.noTarget(patient.id, OrderType.Stop));
                }
                continue;
            }
            const exact = isConfirmedArmorPatient(patient);
            if (exact && patient.hitPoints >= patient.maxHitPoints) continue;
            const depot = exact ? exactDepots.get(patient.id) : [...depots].sort(
                (a, b) => posOf(a).distanceTo(posOf(patient)) - posOf(b).distanceTo(posOf(patient)) || a.id - b.id,
            )[0];
            if (!depot) continue;
            const prev = this.lastDockOrder.get(patient.id);
            const dist = posOf(patient).distanceTo(posOf(depot));
            if (!prev || prev.depotId !== depot.id || (dist > 2.5 && patient.isIdle && tick >= prev.tick + 45)) {
                actionBatcher.push(BatchableAction.toTargetId(patient.id, OrderType.Dock, depot.id));
                this.lastDockOrder.set(patient.id, { depotId: depot.id, tick });
            }
        }

        if (currentPatients.length < Math.max(2, depots.length * 2)) {
            const free = freeConfirmed.sort((a, b) => (b.rules.cost ?? 0) - (a.rules.cost ?? 0) || a.id - b.id)
                .slice(0, 2).find(patient => reachableDepot(patient));
            if (free) return requestSpecificUnits([free.id], 98);
        }

        if (canOperateDepot) {
            // Retain the existing repair policy for miners and legacy parasite observations.
            const infestedCandidates = allOwnCombatVehicles
                .filter((u) => {
                    if (liveSet.has(u.id) || isConfirmedArmorPatient(u) || !infestedSet.has(u.id)) return false;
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
                            if (liveSet.has(u.id) || isConfirmedArmorPatient(u) || u.name === "CMIN") return false;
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

        // 4. British 14-Range Sniper IFV (`SNIPE + FV` -> `ROF 60, Range 14` anti-Desolator / anti-Engineer / anti-Yuri!):
        // Strictly preserves >= 1 empty missile `FV` for anti-air (`实战指南 §3.4 & Card 12`)!
        if (playerData.country?.name === "British") {
            let sniperIfv =
                this.sniperIfvId !== null
                    ? allMissionUnits.find((u) => u.id === this.sniperIfvId && u.name === "FV") ?? null
                    : null;
            if (this.sniperIfvId !== null && !sniperIfv) {
                this.sniperIfvId = null;
            }
            if (sniperIfv && tick >= this.lastSniperOrderTick + 18) {
                const loaded = (sniperIfv.passengerSlotCount ?? 0) > 0;
                const ownSnipers = allMissionUnits.filter((u) => u.name === "SNIPE");
                if (!loaded && ownSnipers.length > 0) {
                    actionBatcher.push(BatchableAction.toTargetId(ownSnipers[0].id, OrderType.EnterTransport, sniperIfv.id));
                    this.lastSniperOrderTick = tick;
                } else if (loaded) {
                    const sPos = posOf(sniperIfv);
                    const highValueInf = enemies
                        .filter(
                            (e) =>
                                (e.type as any) === ObjectType.Infantry &&
                                e.zone !== ZoneType.Air &&
                                posOf(e).distanceTo(sPos) <= 15.5,
                        )
                        .sort((a, b) => {
                            const w = (u: UnitData) =>
                                ["DESO", "YURI", "ENGINEER", "SENGINEER", "TANY", "SPY"].includes(u.name) ? 100 : 30;
                            return w(b) - w(a) || posOf(a).distanceTo(sPos) - posOf(b).distanceTo(sPos);
                        })[0];
                    if (highValueInf) {
                        actionBatcher.push(BatchableAction.toTargetId(sniperIfv.id, OrderType.Attack, highValueInf.id));
                        this.lastSniperOrderTick = tick;
                    } else {
                        const tanks = allOwnCombatVehicles.filter((u) => !u.rules.harvester && u.name !== "FV");
                        if (tanks.length >= 2) {
                            const cx = tanks.reduce((s, t) => s + t.tile.rx, 0) / tanks.length;
                            const cy = tanks.reduce((s, t) => s + t.tile.ry, 0) / tanks.length;
                            const home = playerData.startLocation ?? new Vector2(cx, cy);
                            const dir = home.clone().sub(new Vector2(cx, cy));
                            if (dir.length() > 1) dir.multiplyScalar(3.5 / dir.length());
                            const rearPt = new Vector2(Math.round(cx + dir.x), Math.round(cy + dir.y));
                            if (sPos.distanceTo(rearPt) > 4) {
                                actionBatcher.push(BatchableAction.toPoint(sniperIfv.id, OrderType.Move, rearPt));
                                this.lastSniperOrderTick = tick;
                            }
                        }
                    }
                }
            } else if (!sniperIfv) {
                const freeSnipers = game
                    .getVisibleUnits(player.name, "self", (r) => r.name === "SNIPE")
                    .map((id) => game.getUnitData(id))
                    .filter((u): u is UnitData => !!u && u.hitPoints > 0 && !u.isWarpedOut);
                const emptyMissileFvs = game
                    .getVisibleUnits(player.name, "self", (r) => r.name === "FV")
                    .map((id) => game.getUnitData(id))
                    .filter(
                        (u): u is UnitData =>
                            !!u &&
                            u.id !== this.medicIfvId &&
                            u.hitPoints >= u.maxHitPoints * 0.7 &&
                            (u.passengerSlotCount ?? 0) === 0,
                    );
                if (freeSnipers.length >= 1 && emptyMissileFvs.length >= 2) {
                    this.sniperIfvId = emptyMissileFvs[0].id;
                    return requestSpecificUnits([freeSnipers[0].id, emptyMissileFvs[0].id], 89);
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
        missions.addMission(new VehicleRepairMission(logger, missions));
    }
}
