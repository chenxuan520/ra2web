import { GameApi, GameObjectData, OrderType, SideType, SpeedType, UnitData } from "../../../../game-api";
import {
    Mission,
    MissionAction,
    disbandMission,
    noop,
    requestUnits,
    requestUnitsWithSamePriority,
} from "../mission";
import { MissionController } from "../missionController";
import { DebugLogger, toPathNode, toVector2 } from "../../common/utils";
import { computeAdjacentRect, getAdjacentTiles } from "../../common/tileUtils";
import { MissionContext, SupabotContext } from "../../common/context";
import { UnitComposition } from "../../../strategy/strategy";
import { sampleBattlefieldAt } from "../../common/battlefieldField";

const CAPTURE_COOLDOWN_TICKS = 30;

enum EngineerMissionState {
    Preparing = 0,
    Capturing = 1,
}

const LOST_ENGINEER = "lost_engineer";
const NO_PATH = "no_path";

/**
 * A mission that tries to send an engineer into a building (e.g. to capture tech building or repair bridge)
 */
export class EngineerMission extends Mission {
    private state = EngineerMissionState.Preparing;
    private lastCaptureAttemptTick = -1;

    constructor(
        uniqueName: string,
        private priority: number,
        private captureTargetId: number,
        private escortLevel: number,
        logger: DebugLogger,
    ) {
        super(uniqueName, logger);
    }

    get targetId() {
        return this.captureTargetId;
    }

    public _onAiUpdate(context: MissionContext): MissionAction {
        const { game } = context;
        const actionsApi = context.player.actions;
        const playerData = game.getPlayerData(context.player.name);
        const engineers = this.getUnitsOfTypes(game, ...["SENGINEER", "ENGINEER"]);

        const target = game.getGameObjectData(this.captureTargetId);
        if (!target || target.owner === playerData.name) {
            // Target gone or already captured, disband.
            return disbandMission();
        }

        if (engineers.length === 0 && this.state === EngineerMissionState.Capturing) {
            // Engineer died and we already tried to capture
            return disbandMission(LOST_ENGINEER);
        }

        if (this.state === EngineerMissionState.Preparing) {
            const composition: UnitComposition = {};
        const isBrutal = context.difficulty === "brutal";
        switch (playerData.country!.side) {
            case SideType.Nod:
                composition["SENGINEER"] = 1;
                composition["DOG"] = Math.max(0, Math.min(isBrutal ? 1 : 2, this.escortLevel - 1));
                composition["HTNK"] = isBrutal ? 0 : Math.max(0, this.escortLevel - 2);
                break;
            case SideType.GDI:
                composition["ENGINEER"] = 1;
                composition["ADOG"] = Math.max(0, Math.min(isBrutal ? 1 : 2, this.escortLevel - 1));
                composition["MTNK"] = isBrutal ? 0 : Math.max(0, this.escortLevel - 2);
                break;
        }
            const missingUnits = this.getMissingUnits(game, composition);
            if (missingUnits.length > 0) {
                return requestUnitsWithSamePriority(
                    missingUnits.map(([unitName]) => unitName),
                    this.priority,
                );
            }
            this.state = EngineerMissionState.Capturing;
        }

        if (
            this.state === EngineerMissionState.Capturing &&
            game.getCurrentTick() > this.lastCaptureAttemptTick + CAPTURE_COOLDOWN_TICKS
        ) {
            const engineer = engineers[0];
            if (!canReachStructure(game, engineer, target)) {
                return disbandMission(NO_PATH);
            }
            actionsApi.orderUnits([engineer.id], OrderType.Capture, this.captureTargetId);
            const escortUnits = this.getUnitsOfTypes(game, "DOG", "HTNK", "ADOG", "MTNK");
            if (escortUnits.length > 0) {
                actionsApi.orderUnits(
                    escortUnits.map((u) => u.id),
                    OrderType.Guard,
                    engineer.id,
                );
            }
            // Add a cooldown to deploy attempts.
            this.lastCaptureAttemptTick = game.getCurrentTick();
        }
        return noop();
    }

    public getGlobalDebugText(): string | undefined {
        return undefined;
    }

    public getPriority() {
        return this.priority;
    }
}

function canReachStructure(gameApi: GameApi, engineer: UnitData, target: GameObjectData) {
    const reachabilityMap = gameApi.map.getReachabilityMap(SpeedType.Foot, true);
    // unfortunately we have to test tiles around the target, because the target blocks pathing
    const range = computeAdjacentRect(toVector2(target.tile), target.foundation, 1);
    const adjacentTiles = getAdjacentTiles(gameApi, range, false);
    for (const tile of adjacentTiles) {
        if (
            reachabilityMap.isReachable(toPathNode(engineer.tile, engineer.onBridge ?? false) as any, toPathNode(tile, false) as any)
        ) {
            return true;
        }
    }
    return false;
}

const TECH_CHECK_INTERVAL_TICKS = 300;
const MAX_CAPTURE_ATTEMPT_COUNT = 3;

export class EngineerMissionFactory {
    private lastCheckAt = 0;
    private lostEngineerCounts: { [buildingId: number]: number } = {};
    private noPathCounts: { [buildingId: number]: number } = {};

    getName(): string {
        return "EngineerMissionFactory";
    }

    maybeCreateMissions(context: SupabotContext, missionController: MissionController, logger: DebugLogger): void {
        const { game } = context;
        const playerData = game.getPlayerData(context.player.name);
        const interval = context.difficulty === "brutal" ? 60 : TECH_CHECK_INTERVAL_TICKS;
        if (!(game.getCurrentTick() > this.lastCheckAt + interval)) {
            return;
        }
        this.lastCheckAt = game.getCurrentTick();
        const isBrutal = context.difficulty === "brutal";
        const tick = game.getCurrentTick();

        // Pro 3-Gate Tech Capture Discipline (`能占、能守、不伤首波重工节奏`):
        // Never drain $500-$1500 on multiple early Engineers before Refinery #1 + War Factory #1 or when low on cash!
        if (isBrutal) {
            const refineries = game.getVisibleUnits(playerData.name, "self", (r) => r.refinery).length;
            const factories = game.getVisibleUnits(playerData.name, "self", (r) => r.weaponsFactory).length;
            if (refineries < 1 || playerData.credits < 600) return;
            if (factories < 1 && playerData.credits < 1400) return;
            const activeEngMissions = missionController
                .getMissions()
                .filter((m) => m instanceof EngineerMission).length;
            const maxConcurrent = tick < 7200 ? 1 : 2;
            if (activeEngMissions >= maxConcurrent) return;
        }

        const eligibleTechBuildings = game.getVisibleUnits(
            playerData.name,
            "hostile",
            (r) => r.capturable && (r.produceCashAmount > 0 || (isBrutal && r.name === "CAOUTP")),
        );
        const enemyCombatants = isBrutal
            ? game
                  .getVisibleUnits(
                      playerData.name,
                      "enemy",
                      (r) => r.isSelectableCombatant || Boolean(r.primary || r.secondary || r.canBeOccupied),
                  )
                  .map((id) => game.getUnitData(id))
                  .filter((u): u is UnitData => !!u && !!u.tile)
            : [];

        const startLoc = playerData.startLocation;
        const sortedTargets = isBrutal && startLoc
            ? [...eligibleTechBuildings].sort((a, b) => {
                  const oa = game.getGameObjectData(a);
                  const ob = game.getGameObjectData(b);
                  const cashA = (oa?.rules?.produceCashAmount ?? 0) > 0 ? 1 : 0;
                  const cashB = (ob?.rules?.produceCashAmount ?? 0) > 0 ? 1 : 0;
                  if (cashA !== cashB) return cashB - cashA;
                  const ta = oa?.tile;
                  const tb = ob?.tile;
                  const da = ta ? (ta.rx - startLoc.x) ** 2 + (ta.ry - startLoc.y) ** 2 : Infinity;
                  const db = tb ? (tb.rx - startLoc.x) ** 2 + (tb.ry - startLoc.y) ** 2 : Infinity;
                  return da - db || a - b;
              })
            : eligibleTechBuildings;

        let spawnedThisCheck = 0;
        sortedTargets.forEach((techBuildingId) => {
            if (isBrutal && spawnedThisCheck >= 1) return;
            if (
                this.lostEngineerCounts[techBuildingId] >= MAX_CAPTURE_ATTEMPT_COUNT ||
                this.noPathCounts[techBuildingId] >= MAX_CAPTURE_ATTEMPT_COUNT
            ) {
                return;
            }
            if (isBrutal) {
                const targetObj = game.getGameObjectData(techBuildingId);
                if (!targetObj?.tile) return;
                const refineries = game.getVisibleUnits(playerData.name, "self", (r) => r.refinery).length;
                const factories = game.getVisibleUnits(playerData.name, "self", (r) => r.weaponsFactory).length;
                const distFromHome = startLoc ? Math.hypot(targetObj.tile.rx - startLoc.x, targetObj.tile.ry - startLoc.y) : 0;
                // Before War Factory #1 is built, only capture close oil derricks / outposts (<= 26 tiles); once WF #1 is up, contest up to 52 tiles!
                if (factories < 1 && distFromHome > 26) {
                    return;
                }
                if (targetObj.name === "CAOUTP" && distFromHome > 24 && (tick < 8400 || playerData.credits < 1500)) {
                    return;
                }
                const isCashDerrick = (targetObj.rules?.produceCashAmount ?? 0) > 0;
                if (!isCashDerrick && tick < 12000 && distFromHome > 44) {
                    return;
                }
                const lostCount = this.lostEngineerCounts[techBuildingId] ?? 0;
                if (distFromHome > 32 && lostCount >= 2) {
                    return;
                }
                if (distFromHome > 32 && lostCount >= 1 && (tick < 15000 || playerData.credits < 2000)) {
                    return;
                }
                if (lostCount >= 1 && tick < 9000) {
                    return;
                }
                // Never feed $500 engineers into an enemy-camped or high-threat oil derrick!
                const camped = enemyCombatants.some(
                    (e) => Math.hypot(e.tile.rx - targetObj.tile.rx, e.tile.ry - targetObj.tile.ry) <= 14,
                );
                const fieldSample = sampleBattlefieldAt(game, playerData.name, targetObj.tile.rx, targetObj.tile.ry);
                if (camped || fieldSample.enemyThreat > 25) {
                    return;
                }
            }
            const escortLevel = (this.lostEngineerCounts[techBuildingId] ?? 0) + 1;
            const added = missionController.addMission(
                new EngineerMission(
                    "capture-" + techBuildingId,
                    isBrutal ? 78 : 100,
                    techBuildingId,
                    escortLevel,
                    logger,
                ).withOnFinish((unitIds, reason) => {
                    if (reason === LOST_ENGINEER) {
                        this.lostEngineerCounts[techBuildingId] =
                            (this.lostEngineerCounts[techBuildingId] ?? 0) + 1;
                    } else if (reason === NO_PATH) {
                        this.noPathCounts[techBuildingId] = (this.noPathCounts[techBuildingId] ?? 0) + 1;
                    }
                }),
            );
            if (added) spawnedThisCheck++;
        });
    }
}
