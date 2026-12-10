import { GameApi, ObjectType, OrderType, QueueStatus, QueueType, UnitData, ZoneType } from "../../../game-api";
import { SupabotContext } from "./context";
import { DebugLogger } from "./utils";
import { defendOwnConYardAgainstHeist } from "../mission/missions/armoredHeistMission";
import { getVisibleResourcePatches } from "../building/baseStretchPlacement";
import { markPocketBunkerConsumed } from "./utilityEngine";

type BuildingDamageRecord = { hp: number; recentLoss: number; tick: number; firstTick: number };
const buildingHpByGame = new WeakMap<GameApi, Map<string, Map<number, BuildingDamageRecord>>>();
const lastDirectorSaleTick = new WeakMap<GameApi, Map<string, number>>();
const lastExitClearTickByGame = new WeakMap<GameApi, Map<number, number>>();

function getBuildingAgeTicks(game: GameApi, buildingId: number, currentTick: number): number {
    const byPlayer = buildingHpByGame.get(game);
    if (!byPlayer) return 0;
    for (const state of byPlayer.values()) {
        const rec = state.get(buildingId);
        if (rec) return Math.max(0, currentTick - rec.firstTick);
    }
    return 0;
}

function getLastSaleTick(game: GameApi, playerName: string): number {
    return lastDirectorSaleTick.get(game)?.get(playerName) ?? -Infinity;
}

function recordSaleTick(game: GameApi, playerName: string, tick: number): void {
    let byPlayer = lastDirectorSaleTick.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        lastDirectorSaleTick.set(game, byPlayer);
    }
    byPlayer.set(playerName, tick);
}

function updateBuildingDamageWatch(
    game: GameApi,
    playerName: string,
    buildings: UnitData[],
): Map<number, BuildingDamageRecord> {
    let byPlayer = buildingHpByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        buildingHpByGame.set(game, byPlayer);
    }
    let state = byPlayer.get(playerName);
    const tick = game.getCurrentTick();
    if (!state) {
        state = new Map();
        byPlayer.set(playerName, state);
    }
    const liveIds = new Set(buildings.map((b) => b.id));
    for (const id of state.keys()) {
        if (!liveIds.has(id)) state.delete(id);
    }
    for (const b of buildings) {
        const prev = state.get(b.id);
        if (!prev || tick < prev.tick) {
            state.set(b.id, { hp: b.hitPoints, recentLoss: 0, tick, firstTick: tick });
            continue;
        }
        const deltaLoss = Math.max(0, prev.hp - b.hitPoints);
        const decayedLoss = prev.recentLoss * 0.55 + deltaLoss;
        state.set(b.id, { hp: b.hitPoints, recentLoss: decayedLoss, tick, firstTick: prev.firstTick });
    }
    return state;
}

/**
 * Unified Pro Asset, Liquidity & Tactical Building Micro Director (`assetMicroDirector.ts`):
 *
 * 1. **Anti-Heist ConYard Pack-Dodge (`秒收基地车防工程师`)**:
 *    Packs an uncovered ConYard into an un-capturable MCV if an enemy Engineer closes within 5.8 tiles.
 * 2. **Doomed-Building Last-Frame Salvage (`残血建筑临死秒卖 —— 防送敌军星级 + 秒回款 + 刷步兵挡炮`)**:
 *    Sells doomed buildings (`<= 16%` HP under rapid focus fire — including body-block bunkers that just soaked
 *    340 HP of tank shells!) to deny enemy veterancy XP, refund cash, and spawn free crew infantry!
 * 3. **Cash-Stall Asset Liquidation (`卡钱秒卖闲置地堡 / 冗余枯竭矿场 / 重复建筑盘活产线`)**:
 *    When cash-stalled (`credits < 260` with paused/starved production queues):
 *    - Sells idle peacetime `GAPILL`/`NALASR` bunkers (`> 30` tiles from any enemy),
 *    - Sells redundant or ore-depleted extra Refineries (`when refineries >= 2` and either `harvesters < refineries`
 *      or a back-corner Refinery sits `> 18` tiles from all remaining ore while another Refinery serves active ore!),
 *    - Sells duplicate captured Barracks/Radars (`count >= 2`).
 * 4. **Emergency Combat Blackout Triage (`交战断电秒卖非核心高耗电建筑保巨炮/磁暴塔在线`)**:
 *    Brings offline `GTGCAN`/`TESLA`/`ATESLA` back online immediately during base defense when broke.
 * 5. **War Factory Exit Lane Anti-Jam (`重工门口自动清障`)**:
 *    Scatters idle vehicles blocking active War Factory exit tiles so tanks/harvesters roll out with zero delay.
 */
export function runAssetMicroDirector(context: SupabotContext, logger: DebugLogger): void {
    if (context.difficulty !== "brutal") return;
    const { game, player } = context;
    const tick = game.getCurrentTick();
    if (tick % 6 !== 0) return;

    // 1. ConYard Pack-Dodge vs closing enemy Engineers
    defendOwnConYardAgainstHeist(context, logger);

    const playerData = game.getPlayerData(player.name);
    const sellBuilding = player.actions.sellBuilding?.bind(player.actions);

    const ownBuildings = game
        .getVisibleUnits(player.name, "self", (r) => r.type === ObjectType.Building)
        .map((id) => game.getUnitData(id))
        .filter((b): b is UnitData => !!b && !!b.tile && b.hitPoints > 0);

    if (ownBuildings.length === 0) return;

    const dmgWatch = updateBuildingDamageWatch(game, player.name, ownBuildings);

    const visibleEnemies = game
        .getVisibleUnits(player.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
        .map((id) => game.getUnitData(id))
        .filter((e): e is UnitData => !!e && !!e.tile);

    const counts: Record<string, number> = {};
    for (const b of ownBuildings) {
        counts[b.name] = (counts[b.name] ?? 0) + 1;
    }
    const refineries = ownBuildings.filter((b) => b.rules.refinery);
    const transition = context.campaign?.resourceTransition;
    const transitionSite = transition?.site?.tile;
    const servesTransition = (refinery: UnitData) => refinery.id === transition?.refineryId ||
        (transitionSite?.rx === refinery.tile.rx && transitionSite?.ry === refinery.tile.ry);
    const factories = ownBuildings.filter((b) => b.rules.weaponsFactory);
    const harvesters = game.getVisibleUnits(player.name, "self", (r) => r.harvester).length;

    if (sellBuilding && tick - getLastSaleTick(game, player.name) >= 36) {
        // 2. Doomed Tactical Bunker Last-Frame Salvage (`拍地堡挡炮吸完伤害剩 <=16% 血时秒卖回半价 + 刷步兵再挡一炮`)
        // (Core $2000 Factories/Refineries use wrench repair instead so recoverable buildings are never prematurely sold!)
        for (const b of ownBuildings) {
            if (b.name !== "GAPILL" && b.name !== "NALASR") continue;
            const rec = dmgWatch.get(b.id);
            if (!rec || b.maxHitPoints <= 0) continue;

            const hpRatio = b.hitPoints / b.maxHitPoints;
            const rapidFocusFire = rec.recentLoss >= b.maxHitPoints * 0.05;
            if (hpRatio > 0.16 || !rapidFocusFire) continue;

            markPocketBunkerConsumed(game, player.name);
            sellBuilding(b.id);
            recordSaleTick(game, player.name, tick);
            logger(
                `AssetMicro: salvage-sold body-block ${b.name} #${b.id} at ${Math.round(hpRatio * 100)}% HP (denies enemy vet XP + refunds cash + spawns crew)`,
            );
            return;
        }

        const vehQ = player.production.getQueueData(QueueType.Vehicles);
        const structQ = player.production.getQueueData(QueueType.Structures);

        // 2B. Zero-Refinery $0-Cash Deadlock Rescue (`0矿场 + $0卡死在99%时：先退半成品坦克返现，不够再卖兵营秒出矿场!`):
        if (refineries.length === 0 && playerData.credits < 25 && tick >= 2400 && structQ.items[0]?.rules.refinery) {
            for (const qType of [QueueType.Vehicles, QueueType.Infantry, QueueType.Armory]) {
                const q = player.production.getQueueData(qType);
                const head = q.items[0] as any;
                if (head && q.status !== QueueStatus.Ready && ((head.creditsSpent ?? 0) > 0 || (head.progress ?? 0) > 0)) {
                    player.actions.unqueueFromProduction(qType, head.rules.name, head.rules.type, head.quantity);
                    recordSaleTick(game, player.name, tick);
                    logger(`AssetMicro: refunded partial ${head.rules.name} to break 0-refinery $0 deadlock!`);
                    return;
                }
            }
            const salvageAux = ownBuildings.find((b) =>
                ["GAPILL", "NALASR", "GADEPT", "NADEPT", "AMRADR", "NARADR", "GAPILE", "NAHAND"].includes(b.name),
            );
            if (salvageAux) {
                sellBuilding(salvageAux.id);
                recordSaleTick(game, player.name, tick);
                logger(`AssetMicro: sold ${salvageAux.name} #${salvageAux.id} to finish emergency Refinery at $0!`);
                return;
            }
        }

        const isQueueCashStalled =
            (playerData.credits < 260 &&
                (vehQ.status === QueueStatus.OnHold || structQ.status === QueueStatus.OnHold)) ||
            (harvesters === 0 && playerData.credits < 800);

        // 3A. Duplicate Captured Auxiliary Buildings (`2+` same-side Barracks or Radars)
        if (playerData.credits < 600) {
            const dupAux = ownBuildings.find(
                (b) =>
                    ["GAPILE", "NAHAND", "AMRADR", "NARADR", "GADEPT", "NADEPT"].includes(b.name) &&
                    (counts[b.name] ?? 0) >= 2,
            );
            if (dupAux) {
                sellBuilding(dupAux.id);
                recordSaleTick(game, player.name, tick);
                logger(`AssetMicro: sold duplicate ${dupAux.name} #${dupAux.id} to free power & cash`);
                return;
            }
        }

        // 3B. Cash-Stall Liquidation: Sell Idle Bunkers OR Redundant/Dry Extra Refineries (`卡钱卖地堡 / 卖冗余矿场`)!
        if (isQueueCashStalled && tick >= 3300) {
            // Priority 1: Sell an idle peacetime `GAPILL` / `NALASR` (`> 30` tiles from any enemy, not screening GTGCAN)
            const hasGrandCannon = (counts.GTGCAN ?? 0) > 0;
            const idleBunker = ownBuildings.find((b) => {
                if (b.name !== "GAPILL" && b.name !== "NALASR") return false;
                if (hasGrandCannon && (counts[b.name] ?? 0) <= 1) return false;
                const anyEnemyNear = visibleEnemies.some(
                    (e) => (e.tile.rx - b.tile.rx) ** 2 + (e.tile.ry - b.tile.ry) ** 2 <= 30 * 30,
                );
                return !anyEnemyNear;
            });
            if (idleBunker) {
                markPocketBunkerConsumed(game, player.name);
                sellBuilding(idleBunker.id);
                recordSaleTick(game, player.name, tick);
                logger(`AssetMicro: cash-stall sold idle ${idleBunker.name} #${idleBunker.id} to unfreeze production!`);
                return;
            }

            // Priority 2: Sell a Redundant or Ore-Exhausted Extra Refinery (`refineries >= 2`, never selling our last!)
            // Safe when:
            //   (a) We have excess Refineries relative to active Harvesters (`refineries >= 2 && harvesters <= refineries - 1`,
            //       or `refineries >= 3 && harvesters <= 4` — e.g. already collected the free Harvester!), OR
            //   (b) We have `>= 2` Refineries and one old Refinery is completely dry (`> 18` tiles from all visible ore)
            //       while at least one other Refinery sits close (`<= 14` tiles) to active ore!
            if (refineries.length >= 2) {
                const patches = getVisibleResourcePatches(game, playerData);
                const minOreDist = (ref: UnitData) => {
                    if (patches.length === 0) return 0;
                    return Math.min(
                        ...patches.map((p) =>
                            Math.hypot(p.center.x - ref.tile.rx, p.center.y - ref.tile.ry),
                        ),
                    );
                };

                const refsWithDist = refineries
                    .map((r) => ({ ref: r, oreDist: minOreDist(r) }))
                    .sort((a, b) => b.oreDist - a.oreDist || b.ref.id - a.ref.id);

                const worst = refsWithDist[0];
                const best = refsWithDist[refsWithDist.length - 1];
                // Never drop from 2 Refineries down to 1 (which would revoke dual-refinery 2nd War Factory & Radar unlocks)
                // unless we have 0 Harvesters left and need emergency survival cash!
                const canSellThirdPlusRef =
                    refineries.length >= 3 && (harvesters <= 3 || (worst.oreDist > 18 && best.oreDist <= 13));
                const emergencyZeroMinerSell = refineries.length >= 2 && harvesters === 0;

                // Ensure no harvester is within 4 tiles actively unloading into `worst.ref` right this frame!
                const minerDockingOnWorst = game
                    .getVisibleUnits(player.name, "self", (r) => r.harvester)
                    .some((id) => {
                        const m = game.getUnitData(id);
                        return (
                            !!m?.tile &&
                            (m.tile.rx - worst.ref.tile.rx) ** 2 + (m.tile.ry - worst.ref.tile.ry) ** 2 <= 20
                        );
                    });

                if ((canSellThirdPlusRef || emergencyZeroMinerSell) && !minerDockingOnWorst && !servesTransition(worst.ref)) {
                    sellBuilding(worst.ref.id);
                    recordSaleTick(game, player.name, tick);
                    logger(
                        `AssetMicro: cash-stall sold redundant/dry ${worst.ref.name} #${worst.ref.id} (oreDist=${Math.round(worst.oreDist)}, refs=${refineries.length}, miners=${harvesters})!`,
                    );
                    return;
                }
            }
        }

        // 3B. Pro "Refinery-Sell Harvester Booming (`造矿场拿牛 -> 按阵营最优矿场比卖掉多余/干涸旧矿场`)"
        // Soviet 40-bail `HARV` needs ~1 Refinery per 3 miners (`2` up to 6 miners, `3` for 7-10 miners).
        // Allied 20-bail teleporting `CMIN` needs ~1 Refinery per 2.5 miners (`2` up to 5, `3` for 6-7, `4` for 8-10).
        // Never drops below 2 Refineries (preserving dual-refinery Radar & Multi-Factory unlocks!).
        const ownWarFactories = ownBuildings.filter((b) => b.rules.weaponsFactory).length;
        if (refineries.length >= 3 && tick >= 5400 && !(ownWarFactories === 1 && harvesters >= 4)) {
            const isSoviet = refineries.some((r) => r.name === "NAREFN");
            const idealStandingRefs = isSoviet
                ? Math.max(2, Math.min(3, Math.ceil(harvesters / 3)))
                : Math.max(2, Math.min(4, Math.ceil(harvesters / 2.5)));
            if (refineries.length > idealStandingRefs) {
                const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.oreValue + p.gemValue >= 200);
                const minOreDist = (ref: UnitData) => {
                    if (patches.length === 0) return 0;
                    return Math.min(
                        ...patches.map((p) => Math.hypot(p.center.x - ref.tile.rx, p.center.y - ref.tile.ry)),
                    );
                };
                const refsWithDist = refineries
                    .filter((r) => !servesTransition(r) && getBuildingAgeTicks(game, r.id, tick) >= 90)
                    .map((r) => ({ ref: r, oreDist: minOreDist(r) }))
                    .sort((a, b) => b.oreDist - a.oreDist || a.ref.id - b.ref.id);

                const candidate = refsWithDist.find(({ ref, oreDist }) => {
                    const minerNearDock = game
                        .getVisibleUnits(player.name, "self", (r) => r.harvester)
                        .some((id) => {
                            const m = game.getUnitData(id);
                            return !!m?.tile && (m.tile.rx - ref.tile.rx) ** 2 + (m.tile.ry - ref.tile.ry) ** 2 <= 25;
                        });
                    if (minerNearDock) return false;
                    const hasClusteredPeerRef = refineries.some(
                        (other) =>
                            other.id !== ref.id &&
                            (other.tile.rx - ref.tile.rx) ** 2 + (other.tile.ry - ref.tile.ry) ** 2 <= 16 * 16,
                    );
                    const hasBetterActiveRef = refineries.some(
                        (other) => other.id !== ref.id && minOreDist(other) <= 9,
                    );
                    return hasClusteredPeerRef || (oreDist > 10.5 && hasBetterActiveRef);
                });

                if (candidate) {
                    sellBuilding(candidate.ref.id);
                    recordSaleTick(game, player.name, tick);
                    logger(
                        `AssetMicro: pro refinery-boom sold excess ${candidate.ref.name} #${candidate.ref.id} (oreDist=${Math.round(candidate.oreDist)}, refs=${refineries.length}->${refineries.length - 1}, miners=${harvesters})!`,
                    );
                    return;
                }
            }
        }

        // 4. Emergency Combat Blackout Triage (`交战断电秒卖非核心高耗电建筑保巨炮/磁暴线圈在线`)
        const hasOfflinePoweredTower =
            Boolean(playerData.power?.isLowPower) &&
            ((counts.GTGCAN ?? 0) > 0 || (counts.TESLA ?? 0) > 0 || (counts.ATESLA ?? 0) > 0);
        const baseUnderActiveAttack = visibleEnemies.some((e) =>
            ownBuildings.some((b) => (e.tile.rx - b.tile.rx) ** 2 + (e.tile.ry - b.tile.ry) ** 2 <= 20 * 20),
        );
        if (hasOfflinePoweredTower && baseUnderActiveAttack && playerData.credits < 260) {
            const powerBuildingInProgress =
                structQ.items.length > 0 && (structQ.items[0].rules.power ?? 0) > 0 && playerData.credits >= 180;
            if (!powerBuildingInProgress) {
                const highDrainAux = ownBuildings.find((b) =>
                    ["NATECH", "GATECH", "NARADR", "AMRADR"].includes(b.name),
                );
                if (highDrainAux) {
                    sellBuilding(highDrainAux.id);
                    recordSaleTick(game, player.name, tick);
                    logger(
                        `AssetMicro: emergency blackout sale of ${highDrainAux.name} #${highDrainAux.id} to bring powered defenses online!`,
                    );
                    return;
                }
            }
        }
    }

    // 5. War Factory Exit Lane Anti-Jam (`重工门口自动清障 —— 防止待命/停驻或已集结单位堵死出车口导致重工 Ready 卡死!`)
    const vehQueue = player.production?.getQueueData?.(QueueType.Vehicles);
    if (
        factories.length > 0 &&
        vehQueue &&
        (vehQueue.status === QueueStatus.Active || vehQueue.status === QueueStatus.Ready) &&
        (vehQueue.status === QueueStatus.Ready || tick % 18 === 0) &&
        typeof player.actions.orderUnits === "function"
    ) {
        const readyJam = vehQueue.status === QueueStatus.Ready;
        let clearMap = lastExitClearTickByGame.get(game);
        if (!clearMap) {
            clearMap = new Map();
            lastExitClearTickByGame.set(game, clearMap);
        }
        const ownMobile = game
            .getVisibleUnits(player.name, "self", (r) => r.type === ObjectType.Vehicle || r.type === ObjectType.Infantry)
            .map((id) => game.getUnitData(id))
            .filter(
                (u): u is UnitData =>
                    !!u &&
                    !!u.tile &&
                    u.hitPoints > 0 &&
                    u.canMove === true &&
                    u.zone !== ZoneType.Air &&
                    !u.isFiring &&
                    (readyJam ? !u.rules.harvester || u.isIdle === true : u.isIdle === true && !u.rules.harvester),
            );
        const rally = context.matchAwareness?.getMainRallyPoint?.();
        const cooldown = readyJam ? 12 : 30;
        for (const wf of factories) {
            const fw = wf.foundation?.width ?? 5;
            const fh = wf.foundation?.height ?? 3;
            const exitX = wf.tile.rx + fw;
            const exitY = wf.tile.ry + Math.floor(fh / 2);
            const enemyNearExit = visibleEnemies.some(
                (e) => (e.tile.rx - exitX) ** 2 + (e.tile.ry - exitY) ** 2 <= 14 * 14,
            );
            if (enemyNearExit) continue;

            const blockers = ownMobile.filter((u) => {
                const lastClear = clearMap!.get(u.id) ?? -Infinity;
                if (tick >= lastClear && tick - lastClear < cooldown) return false;
                const inExitThroat =
                    u.tile.rx >= exitX &&
                    u.tile.rx <= exitX + 2 &&
                    Math.abs(u.tile.ry - exitY) <= (readyJam ? 1 : 2);
                return inExitThroat;
            });
            if (blockers.length === 0) continue;

            const ids = blockers.map((u) => u.id);
            for (const id of ids) clearMap.set(id, tick);
            if (readyJam) {
                const lead = blockers[0];
                const sign = (wf.id + lead.id) % 2 === 0 ? 1 : -1;
                const offsets = [
                    [4, 3 * sign],
                    [4, -3 * sign],
                    [5, 0],
                    [3, 4 * sign],
                    [3, -4 * sign],
                    [0, 4 * sign],
                    [0, -4 * sign],
                ] as const;
                let clearDest: { rx: number; ry: number } | undefined;
                for (const [dx, dy] of offsets) {
                    const tx = exitX + dx;
                    const ty = exitY + dy;
                    if (
                        tx >= wf.tile.rx &&
                        tx < wf.tile.rx + fw &&
                        ty >= wf.tile.ry &&
                        ty < wf.tile.ry + fh
                    ) {
                        continue;
                    }
                    const tile = game.mapApi?.getTile?.(tx, ty);
                    if (!tile) continue;
                    const passable =
                        typeof game.mapApi?.isPassableTile === "function" &&
                        lead.rules?.speedType !== undefined &&
                        lead.rules?.movementZone !== undefined
                            ? game.mapApi.isPassableTile(
                                  tile,
                                  lead.rules.speedType,
                                  lead.rules.movementZone,
                                  Boolean(lead.onBridge),
                              )
                            : true;
                    if (passable) {
                        clearDest = { rx: tile.rx, ry: tile.ry };
                        break;
                    }
                }
                if (clearDest) {
                    player.actions.orderUnits(ids, OrderType.Move, clearDest.rx, clearDest.ry);
                } else {
                    player.actions.orderUnits(ids, OrderType.Scatter);
                }
            } else if (rally && Math.hypot(rally.x - exitX, rally.y - exitY) >= 4.5) {
                player.actions.orderUnits(ids, OrderType.Move, Math.round(rally.x), Math.round(rally.y));
            } else {
                player.actions.orderUnits(ids, OrderType.Scatter);
            }
        }
    }
}
