import { estimatedHealthRatio, isObservedLivingUnit } from "../../common/observedUnit";
import { ObjectType, OrderType, QueueType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";

const AIRCRAFT_NAMES = ["BEAG", "ORCA"] as const;
const MAX_STRIKE_JETS = 4;

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

/**
 * Allied precision air-strike wing (`BEAG` Korean Black Eagle / `ORCA` Harrier):
 * Uses the independent `QueueType.Aircrafts` queue (zero contention with War Factory tanks!)
 * once Airforce Command (`GAAIRC`/`AMRADR`) and a stable economy are established.
 * Strikes exposed high-value targets (V3, Prism/Siege, Grand Cannon, Harvesters, War Factories, Power)
 * in coordinated salvos while avoiding dense anti-air umbrellas, then docks at helipads to rearm.
 */
export class AirStrikeMission extends Mission {
    private lastCheckTick = -Infinity;
    private lastOrders = new Map<number, { targetId?: number; order: OrderType; tick: number }>();

    constructor(logger: DebugLogger) {
        super("airStrikeWing", logger);
    }

    getPriority(): number {
        return 42;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "allied precision air strike";
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, actionBatcher } = context;
        const tick = game.getCurrentTick();

        const jets = this.getUnitsOfTypes(game, ...AIRCRAFT_NAMES).filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        const liveIds = new Set(jets.map((u) => u.id));
        for (const id of this.lastOrders.keys()) {
            if (!liveIds.has(id)) this.lastOrders.delete(id);
        }

        const pads = game
            .getVisibleUnits(player.name, "self", (r) => r.name === "GAAIRC" || r.name === "AMRADR")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => !!u && !!u.tile);

        if (jets.length > 0 && tick >= this.lastCheckTick + 12) {
            this.lastCheckTick = tick;
            const enemies = game
                .getVisibleUnits(player.name, "enemy")
                .map((id) => game.getUnitData(id))
                .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

            // Identify enemy anti-air threats
            const sampleJet = jets[0];
            const aaUnits = enemies
                .map((e) => ({ enemy: e, weapon: getCombatWeapon(e, sampleJet, false, game) }))
                .filter((x) => !!x.weapon && x.weapon.weapon?.projectileRules?.isAntiAir);

            const aaRiskAt = (pt: Vector2): number => {
                let risk = 0;
                for (const { enemy, weapon } of aaUnits) {
                    const range = weapon!.range ?? 8;
                    const d = pt.distanceTo(posOf(enemy));
                    if (d <= range + 2) {
                        risk += weapon!.damage / Math.max(1, weapon!.weapon.rules?.rof ?? 1) * 20;
                    }
                }
                return risk;
            };

            const armedJets = jets.filter((j) => (j.ammo ?? 1) > 0 && j.hitPoints >= j.maxHitPoints * 0.45);
            const rearmingJets = jets.filter((j) => (j.ammo ?? 1) === 0 || j.hitPoints < j.maxHitPoints * 0.45);

            // Send empty/heavily damaged jets back to an Airforce Command pad
            for (const jet of rearmingJets) {
                if (pads.length === 0) continue;
                const pad = pads[jet.id % pads.length];
                const distToPad = posOf(jet).distanceTo(posOf(pad));
                if (distToPad > 2) {
                    const prev = this.lastOrders.get(jet.id);
                    if (!prev || prev.order !== OrderType.Dock || prev.targetId !== pad.id || (jet.isIdle && tick >= prev.tick + 45)) {
                        actionBatcher.push(BatchableAction.toTargetId(jet.id, OrderType.Dock, pad.id));
                        this.lastOrders.set(jet.id, { targetId: pad.id, order: OrderType.Dock, tick });
                    }
                }
            }

            if (armedJets.length > 0) {
                const center = posOf(armedJets[0]);
                const scoredCandidates = enemies
                    .filter((e) => {
                        if (e.zone === ZoneType.Air) return false;
                        if (!getCombatWeapon(armedJets[0], e, false, game)) return false;
                        const risk = aaRiskAt(posOf(e));
                        return risk <= armedJets.length * 18;
                    })
                    .map((e) => {
                        const pt = posOf(e);
                        const hpRatio = estimatedHealthRatio(e, game) ?? 1;
                        const maxHp = e.maxHitPoints ?? e.rules.strength ?? 300;
                        const estHp = Math.max(40, maxHp * hpRatio);
                        let score = 0;
                        if (["DESO", "SREF", "MGTK", "V3", "YURI"].includes(e.name)) score += 285;
                        else if (["HTK", "FV"].includes(e.name) && aaRiskAt(pt) <= 22) score += 265;
                        else if (["GTGCAN", "TESLA", "ATESLA"].includes(e.name)) score += 245;
                        else if (e.rules.harvester) score += 225;
                        else if ((e.rules.produceCashAmount ?? 0) > 0) score += 195;
                        else if ((e.rules.power ?? 0) > 0) score += 185;
                        else if (e.rules.weaponsFactory) score += 175;
                        else if (["HTNK", "MTNK", "APOC", "TTNK"].includes(e.name)) score += 155;
                        else if (e.rules.constructionYard || e.rules.refinery) score += 120;
                        else score += 50;

                        score += (1 - hpRatio) * 85;
                        score -= aaRiskAt(pt) * 4;
                        score -= center.distanceTo(pt) * 0.6;
                        return { e, estHp, score };
                    })
                    .sort((a, b) => b.score - a.score || a.e.id - b.e.id);

                if (scoredCandidates.length > 0) {
                    const committedAirDmg = new Map<number, number>();
                    for (const jet of armedJets) {
                        if (isFiringBurst(jet)) continue;
                        const baseJetDmg = jet.name === "BEAG" ? 200 : 150;
                        const picked =
                            scoredCandidates.find((c) => {
                                const assigned = committedAirDmg.get(c.e.id) ?? 0;
                                if (assigned >= c.estHp * 1.05) return false;
                                if ((c.e.type as any) === ObjectType.Building && c.estHp > armedJets.length * baseJetDmg * 1.15 && scoredCandidates.length > 1) {
                                    return false;
                                }
                                return true;
                            }) ?? scoredCandidates[0];

                        const target = picked.e;
                        committedAirDmg.set(target.id, (committedAirDmg.get(target.id) ?? 0) + baseJetDmg);
                        const prev = this.lastOrders.get(jet.id);
                        if (!prev || prev.order !== OrderType.Attack || prev.targetId !== target.id || (jet.isIdle && tick >= prev.tick + 30)) {
                            actionBatcher.push(BatchableAction.toTargetId(jet.id, OrderType.Attack, target.id));
                            this.lastOrders.set(jet.id, { targetId: target.id, order: OrderType.Attack, tick });
                        }
                    }
                }
            }
        }

        // Request Black Eagles / Harriers when we have a pad, >= 3 miners, >= 3 tanks, and healthy cash
        if (pads.length === 0) return noop();
        const available = player.production.getAvailableObjects(QueueType.Aircrafts);
        const jetRule = available.find((r) => r.name === "BEAG") ?? available.find((r) => r.name === "ORCA");
        if (!jetRule) return noop();

        const playerData = game.getPlayerData(player.name);
        const ownedJets = game.getVisibleUnits(player.name, "self", (r) => r.name === "BEAG" || r.name === "ORCA").length;
        const jetCap = Math.min(playerData.credits >= 2400 ? MAX_STRIKE_JETS : 2, pads.length * 4);
        if (ownedJets >= jetCap) return noop();

        const harvesters = game.getVisibleUnits(player.name, "self", (r) => r.harvester).length;
        const coreTanks = game.getVisibleUnits(player.name, "self", (r) =>
            ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].includes(r.name),
        ).length;
        const committed = player.production.getQueueData(QueueType.Aircrafts).items.some((i) => i.rules.name === jetRule.name);

        const isBlackEagle = jetRule.name === "BEAG";
        const minHarv = isBlackEagle ? 3 : 4;
        const minTanks = isBlackEagle ? 5 : 6;
        const minCash = isBlackEagle ? 800 : 1100;
        const enemyDedicatedAa = game.getVisibleUnits(
            player.name,
            "enemy",
            (r) => r.name === "HTK" || r.name === "NAFLAK" || r.name === "NASAM" || r.name === "FV",
        ).length;
        if (!committed && enemyDedicatedAa >= 2 && coreTanks < 7) return noop();
        if (committed || (harvesters >= minHarv && coreTanks >= minTanks && playerData.credits >= minCash)) {
            return requestUnits({ [jetRule.name]: isBlackEagle ? 70 : 58 });
        }

        return noop();
    }
}

export function ensureAirStrikeWing(context: SupabotContext, missions: MissionController, logger: DebugLogger): void {
    if (context.difficulty === "brutal") {
        missions.addMission(new AirStrikeMission(logger));
    }
}
