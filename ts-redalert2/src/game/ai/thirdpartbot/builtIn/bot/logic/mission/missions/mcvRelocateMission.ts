import { GameApi, ObjectType, OrderType, QueueStatus, QueueType, SpeedType, UnitData, Vector2 } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, disbandMission, noop, releaseUnits, requestUnits, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { sampleBattlefieldAt } from "../../common/battlefieldField";
import { getEnemyMovementSummary } from "../../common/enemyIntel";
import { evaluateOpponentDoctrine } from "../../common/opponentDoctrine";
import { canDeployConYard4x4, evaluateMcvRelocationPlan, McvRelocationPlan } from "../../common/utilityEngine";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";
import { findBaseThreat } from "./strategicTargets";

const MCV_NAMES = new Set(["AMCV", "SMCV"]);
const ESCORT_TANKS = new Set(["HTNK", "MTNK", "FV", "HTK"]);
const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

function findEmergencyDeploySpot(game: GameApi, playerName: string, mcv: UnitData): Vector2 | undefined {
    const deploysInto = mcv.rules.deploysInto;
    if (!deploysInto) return undefined;
    const cx = mcv.tile.rx;
    const cy = mcv.tile.ry;
    const center = game.getBuildingPlacementData?.(deploysInto)?.foundationCenter ?? new Vector2(2, 2);
    for (let r = 0; r <= 9; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                if (canDeployConYard4x4(game, playerName, deploysInto, cx + dx, cy + dy)) {
                    return new Vector2(cx + dx + center.x, cy + dy + center.y);
                }
            }
        }
    }
    return undefined;
}

/**
 * Pro MCV Relocation & Escorted Forward Base Pull (`拉基地开二矿 / 拉基地前压架巨炮阵`):
 * - Triggered by continuous site-utility gain (`evaluateMcvRelocationPlan`) when `Structures` & `Armory` are `Idle`.
 * - Packs the Construction Yard via `OrderType.Move`, claims the morphed `AMCV`/`SMCV` on frame 1 at priority `115`
 *   (preventing `ExpansionMission` or `tryInitialMcvDeploy` from interfering), escorts it with 1-2 tanks,
 *   monitors battlefield threat along the route (instant emergency re-deploy if ambushed!), and deploys at the expansion!
 */
export class McvRelocateMission extends Mission<string> {
    private stage: "packing" | "transit" | "deploying" | "emergencyDeploy" = "packing";
    private refineryRequestedAt = 0;
    private deployedAt?: number;
    private nextMinerQueuedTick?: number;
    private mcvId?: number;
    private packOrdered = false;
    private lastOrderTick = -Infinity;
    private deployTries = 0;
    private currentDest: Vector2;

    constructor(
        name: string,
        private plan: McvRelocationPlan,
        private fallbackHome: Vector2,
        private escortIds: number[],
        private createdAt: number,
        logger: DebugLogger,
        private onAborted?: (plan: McvRelocationPlan) => void,
    ) {
        super(name, logger);
        this.currentDest = plan.deployCenter.clone();
    }

    getPriority(): number {
        return 115;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getState(): string {
        return this.stage;
    }

    getGlobalDebugText(): string {
        return `mcv-relocate ${this.plan.reason} (${this.stage})`;
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return disbandMission("not-brutal");
        const { game, player, actionBatcher } = context;
        const tick = game.getCurrentTick();

        // Once a deployed Construction Yard exists after packing completed, release escorts immediately
        // so combat armor returns to the fight while campaign/economy queues start the expansion refinery.
        if (this.stage !== "packing") {
            const conyards = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard);
            if (conyards.length > 0) {
                const cyData = game.getUnitData(conyards[0]);
                const cyPos = cyData?.tile ? new Vector2(cyData.tile.rx, cyData.tile.ry) : this.currentDest;
                const landedAtTarget = cyPos.distanceTo(this.plan.deployCenter) <= 8;
                if (!landedAtTarget) {
                    this.onAborted?.(this.plan);
                }
                this.logger(
                    `MCV relocation complete: ConYard deployed ${landedAtTarget ? "at expansion" : "at fallback"}`,
                );
                return disbandMission(landedAtTarget ? "deployed-at-expansion" : "deployed-fallback");
            }
        }

        if (tick - this.createdAt > 1500) {
            if (this.mcvId !== undefined && game.getUnitData(this.mcvId)) {
                player.actions.orderUnits([this.mcvId], OrderType.DeploySelected);
            }
            this.onAborted?.(this.plan);
            return disbandMission("relocate-timeout");
        }

        // Stage 1: Order ConYard to pack & move, and immediately lock the morphed AMCV/SMCV on frame 1!
        if (this.stage === "packing") {
            const mcvCandidates = game
                .getVisibleUnits(player.name, "self", (r) => MCV_NAMES.has(r.name))
                .map((id) => game.getUnitData(id))
                .filter((u): u is UnitData => !!u && u.hitPoints > 0);

            if (mcvCandidates.length > 0) {
                const mcv = mcvCandidates[0];
                this.mcvId = mcv.id;
                this.stage = "transit";
                return requestSpecificUnits([mcv.id, ...this.escortIds], 115);
            }

            const conyard = game.getUnitData(this.plan.conyardId);
            if (!conyard || conyard.hitPoints <= 0) {
                return disbandMission("conyard-lost");
            }
            if (findBaseThreat(context) || conyard.hitPoints < conyard.maxHitPoints * 0.8) {
                return disbandMission("aborted-before-pack");
            }

            if (!this.packOrdered || tick >= this.lastOrderTick + 45) {
                player.actions.orderUnits([conyard.id], OrderType.Move, Math.round(this.currentDest.x), Math.round(this.currentDest.y));
                this.packOrdered = true;
                this.lastOrderTick = tick;
            }
            return this.escortIds.length > 0 ? requestSpecificUnits(this.escortIds, 92) : noop();
        }

        // Locate our MCV
        const mcv =
            (this.mcvId !== undefined ? game.getUnitData(this.mcvId) : undefined) ??
            this.getUnits(game).find((u) => MCV_NAMES.has(u.name) && u.hitPoints > 0);

        if (!mcv || mcv.hitPoints <= 0) {
            this.onAborted?.(this.plan);
            return disbandMission("mcv-destroyed");
        }
        this.mcvId = mcv.id;

        // Ensure MCV is locked in this mission's unit set so `bot.ts` never auto-deploys it in place
        if (!this.getUnitIds().includes(mcv.id)) {
            return requestSpecificUnits([mcv.id, ...this.escortIds], 115);
        }

        const mcvPos = posOf(mcv);
        const destSample = sampleBattlefieldAt(game, player.name, this.currentDest.x, this.currentDest.y);
        const hereSample = sampleBattlefieldAt(game, player.name, mcvPos.x, mcvPos.y);

        // Live Threat Monitor: if MCV takes fire or destination becomes contested, emergency-deploy immediately!
        if (
            this.stage === "transit" &&
            (mcv.hitPoints < mcv.maxHitPoints * 0.85 || destSample.enemyThreat > 35 || hereSample.enemyThreat > 30)
        ) {
            this.stage = "emergencyDeploy";
            const safeSpot = findEmergencyDeploySpot(game, player.name, mcv);
            const fallbackSample = sampleBattlefieldAt(game, player.name, this.fallbackHome.x, this.fallbackHome.y);
            const curMcvPos = mcv.tile ? new Vector2(mcv.tile.rx, mcv.tile.ry) : this.fallbackHome;
            const useFallbackHome =
                curMcvPos.distanceTo(this.fallbackHome) <= 14 && fallbackSample.enemyThreat <= 15;
            this.currentDest = useFallbackHome ? this.fallbackHome : (safeSpot ?? this.fallbackHome);
            this.deployTries = 0;
        }

        // Command escort tanks to stay 3 tiles ahead of the MCV; release immediately if threatened
        const escorts = this.getUnits(game).filter((u) => ESCORT_TANKS.has(u.name) && u.hitPoints > 0);
        if (escorts.length > 0 && (this.stage === "emergencyDeploy" || findBaseThreat(context))) {
            this.escortIds = [];
            return releaseUnits(escorts.map((u) => u.id));
        }
        if (escorts.length > 0 && tick % 18 === 0) {
            for (const [idx, e] of escorts.entries()) {
                const offset = idx % 2 === 0 ? 2 : -2;
                const guardPt = new Vector2(
                    Math.round(mcvPos.x + offset),
                    Math.round(mcvPos.y + (idx < 2 ? 2 : -2)),
                );
                const targetPt = mcvPos.distanceTo(this.currentDest) > 4 ? this.currentDest : guardPt;
                actionBatcher.push(BatchableAction.toPoint(e.id, OrderType.AttackMove, targetPt));
            }
        }

        const distToDest = mcvPos.distanceTo(this.currentDest);
        if (this.stage === "transit" && distToDest <= 2.5) {
            this.stage = "deploying";
            this.deployTries = 0;
        }

        if (this.stage === "transit") {
            if (tick >= this.lastOrderTick + 36) {
                player.actions.orderUnits([mcv.id], OrderType.Move, Math.round(this.currentDest.x), Math.round(this.currentDest.y));
                this.lastOrderTick = tick;
            }
            return noop();
        }

        // Stage `"deploying"` or `"emergencyDeploy"`
        if (tick >= this.lastOrderTick + 30) {
            this.lastOrderTick = tick;
            this.deployTries++;

            // Clear any friendly units blocking the 4x4 ConYard footprint before deploying!
            const blockingOwn = game
                .getVisibleUnits(player.name, "self", (r) => r.isSelectableCombatant || r.harvester)
                .map((id) => game.getUnitData(id))
                .filter((u): u is UnitData => !!u && u.id !== mcv.id && posOf(u).distanceTo(mcvPos) <= 3.5);
            if (blockingOwn.length > 0 && this.deployTries % 2 === 1) {
                player.actions.orderUnits(
                    blockingOwn.map((u) => u.id),
                    OrderType.Scatter,
                );
            }

            if (this.deployTries % 2 === 1 && distToDest <= 3.5) {
                player.actions.orderUnits([mcv.id], OrderType.DeploySelected);
            } else {
                const altSpot = findEmergencyDeploySpot(game, player.name, mcv);
                if (altSpot) {
                    this.currentDest = altSpot;
                    if (mcvPos.distanceTo(altSpot) <= 1.5) {
                        player.actions.orderUnits([mcv.id], OrderType.DeploySelected);
                    } else {
                        player.actions.orderUnits([mcv.id], OrderType.Move, Math.round(altSpot.x), Math.round(altSpot.y));
                    }
                } else {
                    player.actions.orderUnits([mcv.id], OrderType.DeploySelected);
                }
            }
        }

        return noop();
    }
}

export class McvRelocateMissionFactory {
    private lastCheckTick = -Infinity;
    private lastRelocateTick = -Infinity;
    private vetoedDestByGame = new WeakMap<GameApi, Map<string, number>>();
    private static destKeyOf(plan: McvRelocationPlan): string {
        return `${Math.round(plan.deployCenter.x / 4)},${Math.round(plan.deployCenter.y / 4)}`;
    }
    private isDestVetoed(game: GameApi, plan: McvRelocationPlan): boolean {
        const vetoTick = this.vetoedDestByGame.get(game)?.get(McvRelocateMissionFactory.destKeyOf(plan));
        return vetoTick !== undefined && game.getCurrentTick() - vetoTick < 3600;
    }
    private vetoDest(game: GameApi, plan: McvRelocationPlan): void {
        let vetoMap = this.vetoedDestByGame.get(game);
        if (!vetoMap) { vetoMap = new Map(); this.vetoedDestByGame.set(game, vetoMap); }
        vetoMap.set(McvRelocateMissionFactory.destKeyOf(plan), game.getCurrentTick());
    }

    maybeCreateMissions(
        context: SupabotContext,
        controller: MissionController,
        logger: DebugLogger,
        donorArmy?: Mission<any>,
    ): void {
        if (context.difficulty !== "brutal") return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        const country = game.getPlayerData(player.name).country?.name;
        const mirrorRace = !!game.getPlayers?.()?.some(
            (name) =>
                name !== player.name &&
                !game.areAlliedPlayers(player.name, name) &&
                isSovietCountry(game.getPlayerData(name).country?.name) === isSovietCountry(country),
        );
        const minRelocateTick = mirrorRace ? 7800 : 7200;
        if (tick < minRelocateTick || tick < this.lastRelocateTick + 2700) {
            return;
        }

        const mainArmy = game.getPlayers ? getEnemyMovementSummary(game, player.name).mainArmy : undefined;
        if (mainArmy && mainArmy.count >= 2) {
            const cyId = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard)[0];
            const cyTile = cyId !== undefined ? game.getUnitData(cyId)?.tile : undefined;
            const home = cyTile ? new Vector2(cyTile.rx, cyTile.ry) : game.getPlayerData(player.name).startLocation;
            if (
                home &&
                (mainArmy.centroid.distanceTo(home) <= 44 || mainArmy.projectedPos.distanceTo(home) <= 38)
            ) {
                return;
            }
        }
        const structQ = player.production.getQueueData(QueueType.Structures);
        const armoryQ = player.production.getQueueData(QueueType.Armory);
        if (structQ.status !== QueueStatus.Idle || armoryQ.status === QueueStatus.Active) {
            return;
        }
        if (tick < this.lastCheckTick + 18) {
            return;
        }
        this.lastCheckTick = tick;

        if (
            controller.getMissions().some((m) => m.isActive() && m instanceof McvRelocateMission) ||
            findBaseThreat(context)
        ) {
            return;
        }

        const playerData = game.getPlayerData(player.name);
        const plan = evaluateMcvRelocationPlan(game, playerData);
        // A rejected expansion point stays rejected — the doctrine forbids re-walking the same
        // kill zone on every re-evaluation (`扩张点被否决后禁止每次重评又向同一点出发`).
        if (!plan || this.isDestVetoed(game, plan)) return;

        // Pick up to 2 nearby escort tanks without dropping FieldArmy below 4 vehicles
        const conyard = game.getUnitData(plan.conyardId);
        const originPos = conyard ? posOf(conyard) : playerData.startLocation;
        const donorIds = new Set(donorArmy?.getUnitIds() ?? []);
        const assignedOther = new Set(
            controller
                .getMissions()
                .filter((m) => m !== donorArmy)
                .flatMap((m) => m.getUnitIds()),
        );

        const escorts = game
            .getVisibleUnits(player.name, "self", (r) => ESCORT_TANKS.has(r.name))
            .map((id) => game.getUnitData(id))
            .filter(
                (u): u is UnitData =>
                    !!u &&
                    !assignedOther.has(u.id) &&
                    u.hitPoints >= u.maxHitPoints * 0.7 &&
                    (u.passengerSlotCount ?? 0) === 0 &&
                    posOf(u).distanceTo(originPos) <= 28,
            )
            .sort((a, b) => posOf(a).distanceTo(originPos) - posOf(b).distanceTo(originPos) || a.id - b.id);

        const knownEnemyTanks = Math.max(
            game.getVisibleUnits(
                player.name,
                "enemy",
                (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester,
            ).length,
            game.getPlayers ? evaluateOpponentDoctrine(game, player.name).enemyTankCount : 0,
        );
        const chosenEscorts: number[] = [];
        for (const cand of escorts) {
            if (donorIds.has(cand.id)) {
                if ((donorArmy?.getUnitIds().length ?? 0) <= Math.max(5, knownEnemyTanks)) continue;
                donorArmy?.removeUnit(cand.id);
            }
            chosenEscorts.push(cand.id);
            if (chosenEscorts.length >= 2) break;
        }

        const mission = new McvRelocateMission(
            `mcvRelocate_${tick}`,
            plan,
            originPos,
            chosenEscorts,
            tick,
            logger,
            (abortedPlan) => this.vetoDest(game, abortedPlan),
        );
        if (controller.addMission(mission)) {
            this.lastRelocateTick = tick;
            logger(
                `MCV Relocate (${plan.reason}): moving ConYard #${plan.conyardId} -> (${plan.deployOrigin.rx},${plan.deployOrigin.ry}), utilityGain=${plan.utilityGain.toFixed(1)}`,
            );
        }
    }
}
