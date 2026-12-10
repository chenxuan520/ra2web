import { GameApi, ObjectType, UnitData, Vector2 } from "../../../game-api";
import { getEnemyMovementSummary, getKnownEnemyBuildings } from "./enemyIntel";
import { evaluateOpponentDoctrine } from "./opponentDoctrine";

export type MainFrontPosture = "regrouping" | "defending_home" | "standoff_poke" | "all_out_assault";

export interface MultiFrontState {
    tick: number;
    posture: MainFrontPosture;
    postureChangedAt: number;
    mainFrontAnchor?: Vector2;
    flankRaidActive: boolean;
    flankObjective?: Vector2;
    heistActive: boolean;
    heistObjective?: Vector2;
    enemyPulledToFlankUntil: number;
    enemyPulledToFlankPos?: Vector2;
    enemyPulledToRearUntil: number;
}

const stateByGame = new WeakMap<GameApi, Map<string, MultiFrontState>>();

export function getMultiFrontState(game: GameApi, playerName: string): MultiFrontState {
    let byPlayer = stateByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        stateByGame.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    let st = byPlayer.get(playerName);
    if (!st || tick < st.tick) {
        st = {
            tick,
            posture: "regrouping",
            postureChangedAt: -9999,
            flankRaidActive: false,
            heistActive: false,
            enemyPulledToFlankUntil: -Infinity,
            enemyPulledToRearUntil: -Infinity,
        };
        byPlayer.set(playerName, st);
    }
    return st;
}

/**
 * Update the Main Army's posture with a 45-tick (~3 game seconds) hysteresis lock
 * (`红警1006高手战术与AI规则.pdf` §1.3 & §3.4: prevents attack/retreat boundary oscillation!),
 * while allowing immediate 0-tick preemption for `defending_home` emergencies!
 */
export function updateMainFrontPosture(
    game: GameApi,
    playerName: string,
    desired: MainFrontPosture,
    anchor?: Vector2,
): MainFrontPosture {
    const st = getMultiFrontState(game, playerName);
    const tick = game.getCurrentTick();
    st.tick = tick;
    if (anchor) {
        st.mainFrontAnchor = anchor.clone();
    }

    if (desired === st.posture) {
        return st.posture;
    }

    // Immediate retreat (`regrouping`), home defense (`defending_home`), OR capitalizing on a multi-front enemy split bypasses hysteresis!
    const urgentOverride =
        desired === "regrouping" ||
        desired === "defending_home" ||
        st.posture === "defending_home" ||
        (desired === "all_out_assault" && isEnemySplitByMultiFront(game, playerName));

    if (!urgentOverride && tick - st.postureChangedAt < 45) {
        return st.posture;
    }

    st.posture = desired;
    st.postureChangedAt = tick;
    return st.posture;
}

export function reportFlankRaidStatus(
    game: GameApi,
    playerName: string,
    active: boolean,
    objective?: Vector2,
): void {
    const st = getMultiFrontState(game, playerName);
    st.tick = game.getCurrentTick();
    st.flankRaidActive = active;
    st.flankObjective = active && objective ? objective.clone() : undefined;
}

export function reportHeistStatus(
    game: GameApi,
    playerName: string,
    active: boolean,
    objective?: Vector2,
): void {
    const st = getMultiFrontState(game, playerName);
    st.tick = game.getCurrentTick();
    st.heistActive = active;
    st.heistObjective = active && objective ? objective.clone() : undefined;
}

export function reportEnemyPulledToFlank(
    game: GameApi,
    playerName: string,
    pullPos: Vector2,
    durationTicks = 210,
): void {
    const st = getMultiFrontState(game, playerName);
    const tick = game.getCurrentTick();
    st.tick = tick;
    st.enemyPulledToFlankUntil = Math.max(st.enemyPulledToFlankUntil, tick + durationTicks);
    st.enemyPulledToFlankPos = pullPos.clone();
}

export function reportEnemyPulledToRear(
    game: GameApi,
    playerName: string,
    durationTicks = 210,
): void {
    const st = getMultiFrontState(game, playerName);
    const tick = game.getCurrentTick();
    st.tick = tick;
    st.enemyPulledToRearUntil = Math.max(st.enemyPulledToRearUntil, tick + durationTicks);
}

/**
 * Returns true when our Main Army is actively applying forward pressure (`standoff_poke` or `all_out_assault`),
 * pinning the opponent's attention on the front so our Escorted Flank Raid & Backdoor Heist can strike!
 */
export function isMainFrontPinningEnemy(game: GameApi, playerName: string): boolean {
    const st = getMultiFrontState(game, playerName);
    if (game.getCurrentTick() - st.tick > 90) return false;
    return st.posture === "standoff_poke" || st.posture === "all_out_assault";
}

/**
 * Returns true when our Flank Raid or Backdoor Heist just pulled >= 2-3 enemy combat vehicles away from the main front,
 * signaling `FieldArmyMission` to convert `standoff_poke` -> `all_out_assault` and punish the weakened front!
 */
export function isEnemySplitByMultiFront(game: GameApi, playerName: string): boolean {
    const st = getMultiFrontState(game, playerName);
    const tick = game.getCurrentTick();
    if (tick < st.enemyPulledToFlankUntil || tick < st.enemyPulledToRearUntil) {
        return true;
    }
    if ((st.flankRaidActive && st.flankObjective) || (st.heistActive && st.heistObjective)) {
        if (game.getPlayers) {
            const move = getEnemyMovementSummary(game, playerName);
            for (const sq of move.movingSquads) {
                if (sq.count < 2) continue;
                if (st.flankObjective && sq.projectedPos.distanceTo(st.flankObjective) <= 18) {
                    return true;
                }
                if (st.heistObjective && sq.projectedPos.distanceTo(st.heistObjective) <= 18) {
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * Select up to `1` healthy mobile anti-air / anti-infantry / anti-spider escort (`HTK` Flak Track or `FV` Missile IFV)
 * to accompany a 3-4 tank Flank Raid so raid tanks are NEVER naked against Rocketeers, Terror Drones, or GI screens!
 * Strictly preserves at least `1` AA vehicle with the Main Army / Home Base (`RA2_1006_Strategy_Guide_v2.pdf` §3.4).
 */
export function selectRaidEscortVehicle(
    game: GameApi,
    playerName: string,
    candidatePool: UnitData[],
    raidOrigin: Vector2,
): UnitData | undefined {
    const allOwnAa = game
        .getVisibleUnits(playerName, "self", (r) => r.name === "HTK" || r.name === "FV")
        .map((id) => game.getUnitData(id))
        .filter(
            (u): u is UnitData =>
                !!u &&
                u.hitPoints > 0 &&
                !u.isWarpedOut &&
                (u.passengerSlotCount ?? 0) === 0 &&
                (u.primaryWeapon?.damage ?? 1) > 0, // Never steal a negative-damage Medic Repair IFV!
        );

    // Keep at least 1 dedicated AA vehicle for our Main Army / Home Base!
    if (allOwnAa.length < 2) return undefined;

    const poolIds = new Set(candidatePool.map((u) => u.id));
    return allOwnAa
        .filter((u) => poolIds.has(u.id) && u.hitPoints >= u.maxHitPoints * 0.7 && u.canMove)
        .sort(
            (a, b) =>
                new Vector2(a.tile.rx, a.tile.ry).distanceTo(raidOrigin) -
                    new Vector2(b.tile.rx, b.tile.ry).distanceTo(raidOrigin) || a.id - b.id,
        )[0];
}

export function isCombatVehicleUnit(u: UnitData): boolean {
    return (
        ((u.type as any) === ObjectType.Vehicle || u.rules?.type === ObjectType.Vehicle) &&
        Boolean(u.rules?.isSelectableCombatant) &&
        !u.rules?.harvester
    );
}

/**
 * Decisive All-Out Convergence Horn ("决战合流总攻号角"):
 * Fires when our army holds overwhelming armored superiority (`>= 10` tanks & `>= 1.6x` enemy tanks / `+4` lead)
 * OR has destroyed the enemy's War Factories (`enemyFactoryCount === 0` after scouting them) with `>= 6` tanks!
 * Signals all secondary missions to stop detaching tanks, release idle guards, and converge onto enemy Production/ConYard!
 */
export function isDecisiveAllOutWindow(game: GameApi, playerName: string): boolean {
    if (!game.getPlayers) return false;
    const tick = game.getCurrentTick();
    if (tick < 5400) return false;

    const doc = evaluateOpponentDoctrine(game, playerName);
    if (!doc.enemyBaseKnown) return false;

    const playerData = game.getPlayerData(playerName);
    const home = playerData?.startLocation;
    if (home) {
        const homeThreatened = game
            .getVisibleUnits(playerName, "enemy", (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester)
            .some((id) => {
                const e = game.getUnitData(id);
                return !!e?.tile && (e.tile.rx - home.x) ** 2 + (e.tile.ry - home.y) ** 2 <= 22 * 22;
            });
        if (homeThreatened) return false;
    }

    const ownVehicles = game
        .getVisibleUnits(playerName, "self", (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester)
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && u.hitPoints > 0 && !u.isWarpedOut && u.hasActiveParasite !== true);

    const ownCore = ownVehicles.filter((u) => ["MTNK", "HTNK", "APOC", "MGTK", "SREF"].includes(u.name)).length;
    if (ownCore < 6) return false;

    const hasSiege =
        ownVehicles.some((u) => u.name === "SREF" || u.name === "V3") ||
        game.getVisibleUnits(playerName, "self", (r) => r.name === "ZEP").length > 0;

    const enemyTanks = doc.enemyTankCount;

    // 1. Overwhelming Armored Mass (`>= 10` tanks & `>= 1.6x`, or `>= 8` tanks & `>= 1.75x` enemy tanks with `+4` lead)
    if (
        (ownCore >= 10 && ownCore >= Math.max(Math.ceil(enemyTanks * 1.6), enemyTanks + 4)) ||
        (ownCore >= 8 && ownCore >= Math.max(Math.ceil(enemyTanks * 1.75), enemyTanks + 4))
    ) {
        if (doc.enemyHeavyTowerCount >= 2 && !hasSiege && ownCore < 14) return false;
        return true;
    }

    // 2. Enemy War Factory Eliminated (`断重工锁喉决战`: previously scouted enemy WF is gone & we lead by >= 3 tanks!)
    if (
        tick >= 7200 &&
        doc.enemyFactoryKnown &&
        doc.enemyFactoryCount === 0 &&
        doc.enemyHeavyTowerCount === 0 &&
        ownCore >= 6 &&
        ownCore >= enemyTanks + 3
    ) {
        return true;
    }

    return false;
}

export function findDecisiveThroatTarget(game: GameApi, playerName: string): Vector2 | undefined {
    const visEnemies = game
        .getVisibleUnits(playerName, "enemy", (r) => r.weaponsFactory || r.constructionYard)
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile && u.hitPoints > 0);
    const visWf = visEnemies.find((u) => u.rules.weaponsFactory);
    if (visWf) return new Vector2(visWf.tile.rx, visWf.tile.ry);
    const visCy = visEnemies.find((u) => u.rules.constructionYard);
    if (visCy) return new Vector2(visCy.tile.rx, visCy.tile.ry);

    const known = getKnownEnemyBuildings(game, playerName);
    const memWf = known.find((b) => b.rules.weaponsFactory);
    if (memWf) return new Vector2(memWf.tile.rx, memWf.tile.ry);
    const memCy = known.find((b) => b.rules.constructionYard);
    if (memCy) return new Vector2(memCy.tile.rx, memCy.tile.ry);

    return evaluateOpponentDoctrine(game, playerName).enemyBaseCenter;
}
