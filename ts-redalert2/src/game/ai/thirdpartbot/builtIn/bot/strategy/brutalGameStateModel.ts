import { SupabotContext } from "../logic/common/context";
import { getVisibleResourcePatches, VisibleResourcePatch } from "../logic/building/baseStretchPlacement";
import { getEnemyMovementSummary } from "../logic/common/enemyIntel";
import { evaluateOpponentDoctrine, OpponentDoctrineProfile } from "../logic/common/opponentDoctrine";
import { readStrategicSituation, StrategicSituation } from "./nationalComposition";
import type { GameApi, PlayerData, UnitData, Vector2 } from "../../game-api";

/**
 * Global measured state snapshot for the central decision engine (`全局可量化状态`).
 * Every field is derived from legal observations and the merged rules/INI values only;
 * the decision engine computes expected-value scores from this state instead of scattering
 * scene-specific thresholds through the codebase.
 */
export interface BrutalGameState {
    tick: number;
    credits: number;
    incomePerTick: number;
    soviet: boolean;
    // Economy
    miners: number;
    refineries: number;
    factories: number;
    depots: number;
    oreAvailable: boolean;
    servedOreValue: number;
    openOreValue: number;
    /** Best reachable unserved patch by income-return-per-distance terms (if any). */
    bestOpenPatch?: VisibleResourcePatch & { estimateValuePerTick?: number };
    // Military (own)
    armorCount: number;
    infantryCount: number;
    dogCount: number;
    aaCount: number;
    airCount: number;
    damagedCoreCount: number;
    /** Sum of (1 - hpRatio) × unit cost over damaged core vehicles — depot's conversion value. */
    damagedArmorValueEstimate: number;
    // Enemy (known intel)
    enemyArmorKnown: number;
    enemyInfantryCount: number;
    enemyAirKnown: number;
    enemyMinerCount: number;
    enemyMainBall?: { centroid: Vector2; projectedPos: Vector2; count: number; velocity: Vector2 };
    doctrine?: OpponentDoctrineProfile;
    situation: StrategicSituation;
}

function isEnemyVehicleRules(rules: unknown): boolean {
    const r = rules as { type?: unknown; isSelectableCombatant?: boolean; harvester?: boolean };
    return !!r && (r as { type?: number }).type === 2 && !!r.isSelectableCombatant && !r.harvester;
}

/**
 * One-call snapshot. Everything downstream (budget, posture, dispatch) reads from the result;
 * the game API is only touched here so the decision layer stays a pure formula evaluation.
 */
export function readBrutalGameState(context: SupabotContext, estimateIncomePerTick: (pd: PlayerData) => number, getQueueMinerCount?: () => number): BrutalGameState | undefined {
    const { game, player } = context;
    if (context.difficulty !== "brutal") return undefined;
    const playerData = game.getPlayerData(player.name);
    const situation = readStrategicSituation(game, playerData);
    const tick = game.getCurrentTick();

    const factories = (situation.own.GAWEAP ?? 0) + (situation.own.NAWEAP ?? 0);
    const refineries = (situation.own.GAREFN ?? 0) + (situation.own.NAREFN ?? 0);
    const depots = (situation.own.GADEPT ?? 0) + (situation.own.NADEPT ?? 0);
    const miners = situation.harvesters;
    const queuedMiners = getQueueMinerCount?.() ?? 0;
    const patches = situation.own ? getVisibleResourcePatches(game, playerData) : [];
    const oreAvailable = !game.mapApi?.getAllTilesResourceData ||
        (game.mapApi.getAllTilesResourceData().some(resource => (resource.ore > 0 || resource.gems > 0) &&
            (!game.mapApi.isVisibleTile || game.mapApi.isVisibleTile(resource.tile, playerData.name))) ?? true);

    const armorCount = ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].reduce((sum, name) => sum + (situation.own[name] ?? 0), 0);
    const dogCount = (situation.own.DOG ?? 0) + (situation.own.ADOG ?? 0);
    const aaCount = (situation.own.FV ?? 0) + (situation.own.HTK ?? 0);
    const airCount = (situation.own.BEAG ?? 0) + (situation.own.ORCA ?? 0) + (situation.own.ZEP ?? 0);
    const damagedCoreUnits = game
        .getVisibleUnits(player.name, "self", rules => ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].includes(rules.name))
        .map(id => ((game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as any))
        .filter((unit): unit is UnitData => !!unit && (typeof unit.hitPoints === "number" && typeof unit.maxHitPoints === "number" &&
            unit.maxHitPoints > 0 && unit.hitPoints < unit.maxHitPoints * 0.7 || unit.hasActiveParasite === true));
    const damagedArmorValueEstimate = damagedCoreUnits.reduce((sum, unit) =>
        sum + (unit.hasActiveParasite ? (unit.rules.cost ?? 900) : (1 - unit.hitPoints! / unit.maxHitPoints!) * (unit.rules.cost ?? 900)), 0);

    const enemyMainBall = game.getPlayers && playerData.startLocation
        ? getEnemyMovementSummary(game, playerData.name).mainArmy
        : undefined;
    const doctrine = game.getPlayers ? evaluateOpponentDoctrine(game, playerData.name) : undefined;

    const countEnemy = (predicate: (rules: any) => boolean) =>
        game.getVisibleUnits(player.name, "enemy", predicate).length;
    const enemyArmorKnown = Math.max(countEnemy(isEnemyVehicleRules), doctrine?.enemyTankCount ?? 0);

    return {
        tick,
        credits: playerData.credits,
        incomePerTick: estimateIncomePerTick(playerData),
        soviet: situation.country === "Russians" || situation.country === "Arabs" || situation.country === "Lybians" || situation.country === "Confederation",
        miners, refineries, factories, depots, oreAvailable,
        servedOreValue: patches.filter(patch => patch.isServed).reduce((sum, patch) => sum + patch.oreValue + patch.gemValue, 0),
        openOreValue: patches.filter(patch => !patch.isServed).reduce((sum, patch) => sum + patch.oreValue + patch.gemValue, 0),
        bestOpenPatch: undefined,
        armorCount,
        infantryCount: situation.own.E1 ?? situation.own.E2 ?? 0,
        dogCount,
        aaCount,
        airCount,
        damagedCoreCount: damagedCoreUnits.length,
        damagedArmorValueEstimate,
        enemyArmorKnown,
        enemyInfantryCount: situation.enemy.infantry,
        enemyAirKnown: situation.enemy.aircraft,
        enemyMinerCount: doctrine?.enemyMinerCount ?? 0,
        enemyMainBall: enemyMainBall ? {
            centroid: enemyMainBall.centroid,
            projectedPos: enemyMainBall.projectedPos,
            count: enemyMainBall.count,
            velocity: enemyMainBall.velocity as unknown as Vector2,
        } : undefined,
        doctrine,
        situation,
    };
}
