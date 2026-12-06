import { GameApi, PlayerData, TechnoRules, Vector2 } from "../../../game-api";
import { getPointTowardsOtherPoint } from "../map/map";
import { GlobalThreat } from "../threat/threat";
import { AiBuildingRules, getDefaultPlacementLocation, numBuildingsOwnedOfType } from "./buildingRules";
import { getStaticDefencePlacement } from "./common";
import { isMirrorRace } from "./economyPlan";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { evaluateOpponentDoctrine } from "../common/opponentDoctrine";

/** Known enemy armor lead at which allied home tears down the prism line (`敌多一两台, 光棱来兜`). */
const ATESLA_ENEMY_LEAD = 1;
/** Priority above tanks/mirages once rhinos are marching on the base. */
const ATESLA_DOCTRINE_PRIORITY = 86;

export class AntiGroundStaticDefence implements AiBuildingRules {
    constructor(
        private basePriority: number,
        private baseAmount: number,
        private groundStrength: number,
        private limit: number,
    ) {}

    getPlacementLocation(
        game: GameApi,
        playerData: PlayerData,
        technoRules: TechnoRules,
    ): { rx: number; ry: number } | undefined {
        return getStaticDefencePlacement(game, playerData, technoRules);
    }

    getPriority(
        game: GameApi,
        playerData: PlayerData,
        technoRules: TechnoRules,
        threatCache: GlobalThreat | null,
    ): number {
        const numOwned = numBuildingsOwnedOfType(game, playerData, technoRules);
        if (numOwned >= this.limit) {
            return 0;
        }
        // Allied-vs-Soviet docs: prism outranges rhinos at 1.4x成本- tier (1500c, 8 range > rhino 5.75);
        // queue it whenever the known enemy armor lead (1) meets an owned radar — the standstill at
        // home never starts, the incoming flood gets mashed by tower + armor line instead.
        // Mirrors never fund this (measured: attrition games starve the mirror tank line dry).
        if (technoRules.name === "ATESLA" && !isSovietCountry(playerData.country?.name) && !isMirrorRace(game, playerData)) {
            const situation = readStrategicSituation(game, playerData);
            const ownRadar = ((situation.own.AMRADR ?? 0) + (situation.own.GAAIRC ?? 0) + (situation.own.GASPYSAT ?? 0)) > 0;
            const enemyArmorKnown = evaluateOpponentDoctrine(game, playerData.name).enemyTankCount;
            if (ownRadar && enemyArmorKnown >= countCoreTanks(situation) + ATESLA_ENEMY_LEAD) {
                return ATESLA_DOCTRINE_PRIORITY;
            }
        }
        // If the enemy's ground power is increasing we should try to keep up.
        if (threatCache) {
            let denominator =
                threatCache.totalAvailableAntiGroundFirepower + threatCache.totalDefensivePower + this.groundStrength;
            if (threatCache.totalOffensiveLandThreat > denominator * 1.1) {
                return this.basePriority * (threatCache.totalOffensiveLandThreat / Math.max(1, denominator));
            } else {
                return 0;
            }
        }
        const strengthPerCost = (this.groundStrength / technoRules.cost) * 1000;
        return this.basePriority * (1.0 - numOwned / this.baseAmount) * strengthPerCost;
    }

    getMaxCount(
        game: GameApi,
        playerData: PlayerData,
        technoRules: TechnoRules,
        threatCache: GlobalThreat | null,
    ): number | null {
        return null;
    }
}
