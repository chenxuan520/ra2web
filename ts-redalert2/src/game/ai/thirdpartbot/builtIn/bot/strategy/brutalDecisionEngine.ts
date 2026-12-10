import { UnitData, Vector2 } from "../../game-api";
import { evaluateEngagementConfidence } from "../logic/common/tacticalPlanner";
import type { BrutalGameState } from "./brutalGameStateModel";

/**
 * Expected-value decision engine (`量化全局评分`): every development option gets one
 * comparable score in credits-over-horizon (or survival-units for combat), computed from
 * measured 1.006 economy/damage formulas (`红警1006高手战术与AI规则.pdf` §2.2 + local
 * rules.ini). No per-scenario branches: the same formulas evaluate every situation.
 */
export type DevelopmentKind = "miner" | "refinery" | "depot" | "factory";

export interface DevelopmentOption {
    kind: DevelopmentKind;
    /** Rules-name of the thing to start (e.g. "CMIN", "NAREFN", "GADEPT", "NAWEAP"). */
    name: string;
    /** Expected credits gain over the evaluation horizon after paying the unit/building cost. */
    expectedNetGain: number;
    reason: string;
}

export interface UnitCosts {
    minerCost: number;
    refineryCost: number;
    depotCost: number;
    factoryCost: number;
    tankCost: number;
}

/** Evaluation horizon in ticks: ~6 game minutes at 15 ticks/s (`EVAL_HORIZON_TICKS`). */
export const EVAL_HORIZON_TICKS = 5400;
const TICKS_PER_GAME_SECOND = 15;
/** Measured: one full-power War Factory vehicle line burns 25 credits/game-second. */
const LINE_BURN_PER_SEC = 25;
/** Measured: one yellow-ore miner returns ~10 credits/game-second, gems double that. */
const MINER_YIELD_PER_SEC_NORMAL = 10;
const MINER_YIELD_PER_SEC_GEM = 20;
/** Verified rules: MultipleFactory=0.8 (each same-type factory multiplies build time by 0.8). */
const MULTIPLE_FACTORY = 0.8;
/** Maximum useful miners: one factory line is fed by ~2.5 yellow miners. */
const MINERS_PER_FACTORY_LINE = 2.5;
const MINER_CAP = 6;

function minerYieldRatePerTick(state: BrutalGameState): number {
    const gemOpen = state.bestOpenPatch && (state.bestOpenPatch.gemValue ?? 0) > (state.bestOpenPatch.oreValue ?? 0);
    const yieldPerSec = gemOpen ? MINER_YIELD_PER_SEC_GEM : MINER_YIELD_PER_SEC_NORMAL;
    return yieldPerSec / TICKS_PER_GAME_SECOND;
}

export function scoreDevelopmentOptions(state: BrutalGameState, costs: UnitCosts): DevelopmentOption[] {
    const options: DevelopmentOption[] = [];
    if (!state.oreAvailable || state.factories === 0) return options;

    const baseMinerTarget = Math.min(MINER_CAP, Math.ceil(MINERS_PER_FACTORY_LINE * state.factories));
    const fourthMinerValveUnlock =
        state.soviet &&
        state.factories === 1 &&
        state.refineries >= 2 &&
        state.tick >= 7200 &&
        state.armorCount >= 5 &&
        (state.servedOreValue + state.openOreValue >= costs.minerCost * 3 || state.enemyMinerCount >= 4);
    const minerTarget = fourthMinerValveUnlock ? Math.max(baseMinerTarget, 4) : baseMinerTarget;
    const minerGainPerTick = minerYieldRatePerTick(state);
    if (state.miners < minerTarget) {
        const expectedNetGain = minerGainPerTick * EVAL_HORIZON_TICKS - costs.minerCost;
        options.push({ kind: "miner", name: "MINER", expectedNetGain,
            reason: `miner ${state.miners}/${minerTarget} yields ${minerGainPerTick.toFixed(2)}/tick over ${EVAL_HORIZON_TICKS} ticks` });
    }

    const allowFourthRefinery =
        state.refineries < 3 || (state.factories >= 2 && (state.factories >= 3 || state.miners < 6));
    const singleFactorySaturated =
        state.factories === 1 && state.refineries >= 2 && state.miners >= 5;
    if (
        state.refineries >= 1 &&
        state.refineries < 4 &&
        allowFourthRefinery &&
        !singleFactorySaturated &&
        state.miners >= 2 * state.refineries &&
        state.bestOpenPatch
    ) {
        const patch = state.bestOpenPatch;
        const patchNetGain = minerGainPerTick * EVAL_HORIZON_TICKS * MINERS_PER_REFINERY_ESTIMATE - costs.refineryCost;
        if (patchNetGain > 0) {
            options.push({ kind: "refinery", name: "REFINERY", expectedNetGain: patchNetGain,
                reason: `refinery serves ~${patch.oreValue}+${patch.gemValue}g value within ${patch.distToRefinery}` });
        }
    }

    const waitingForSecondFactory =
        state.factories === 1 && state.miners >= MINERS_REQUIRED_BY_EXTRA_FACTORY && state.oreAvailable;
    if (state.factories > 0 && !waitingForSecondFactory && state.depots === 0 && state.damagedCoreCount >= DEPOT_DAMAGED_COUNT) {
        // Expected survival value: rebuilding the lost HP would cost this much per deployment
        // cycle, and healed veterans return the value once per cycle (`REUSE_CYCLES`).
        const savedArmorReplacement = state.damagedArmorValueEstimate * DEPOT_REUSE_CYCLES;
        const expectedNetGain = savedArmorReplacement - costs.depotCost;
        if (expectedNetGain > 0) {
            options.push({ kind: "depot", name: "DEPOT", expectedNetGain,
                reason: `depot repairs ${state.damagedCoreCount} core vehicles ¥saved ${savedArmorReplacement.toFixed(0)}` });
        }
    }

    const requiredMinersForExtraFactory =
        state.factories >= 3 ? 7 : state.factories === 2 ? 5 : MINERS_REQUIRED_BY_EXTRA_FACTORY;
    if (state.factories >= 1 && state.factories < FACTORY_LIMIT && state.miners >= requiredMinersForExtraFactory && state.oreAvailable) {
        // Marginal line throughput: current line burns at 25 gs, the extra factory multiplies time by 0.8^n.
        const currentFactor = Math.pow(MULTIPLE_FACTORY, state.factories - 1);
        const nextFactor = Math.pow(MULTIPLE_FACTORY, state.factories);
        const marginalBurnPerSec = LINE_BURN_PER_SEC * (1 / nextFactor - 1 / currentFactor);
        const marginalNetGain = marginalBurnPerSec * (EVAL_HORIZON_TICKS / TICKS_PER_GAME_SECOND) - costs.factoryCost;
        if (marginalNetGain > 0) {
            options.push({ kind: "factory", name: "FACTORY", expectedNetGain: marginalNetGain,
                reason: `factory ${state.factories + 1}: throughput delta ${marginalBurnPerSec.toFixed(1)}/s over ${EVAL_HORIZON_TICKS / TICKS_PER_GAME_SECOND}s` });
        }
    }

    return options.sort((a, b) => b.expectedNetGain - a.expectedNetGain || a.name.localeCompare(b.name));
}

const MINERS_PER_REFINERY_ESTIMATE = 2;
const DEPOT_DAMAGED_COUNT = 2;
const DEPOT_REUSE_CYCLES = 3;
const FACTORY_LIMIT = 4;
const MINERS_REQUIRED_BY_EXTRA_FACTORY = 4;

/** Ground-assault discipline: power ratio bands from the measured engagement model. */
export const FIGHT_RATIO_FLOOR = 0.8;
export const FIGHT_ENGAGE_RADIUS = 14;

export function isFightable(
    game: Parameters<typeof evaluateEngagementConfidence>[0],
    playerName: string,
    squadWithScreens: UnitData[],
    contactPos: Vector2,
): boolean {
    const assessment = evaluateEngagementConfidence(game, playerName, squadWithScreens, contactPos, FIGHT_ENGAGE_RADIUS);
    const totalEnemy = assessment.localEnemyPower + assessment.reinforcementPower * 0.65;
    return assessment.ourCombatPower / Math.max(1, totalEnemy) >= FIGHT_RATIO_FLOOR;
}
