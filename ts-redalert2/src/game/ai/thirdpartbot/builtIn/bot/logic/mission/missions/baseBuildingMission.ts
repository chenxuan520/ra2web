import { GameApi, PlayerData, QueueStatus, QueueType, TechnoRules } from "../../../../game-api";
import { MissionContext } from "../../common/context";
import { DebugLogger, maxBy } from "../../common/utils";
import { buildStructureAtLocation, Mission, MissionAction, noop } from "../mission";
import { GlobalThreat } from "../../threat/threat";
import {
    BUILDING_NAME_TO_RULES,
    DEFAULT_BUILDING_PRIORITY,
    getDefaultPlacementLocation,
} from "../../building/buildingRules";
import { queueTypeToName } from "../../building/queueController";
import { getGrandCannonPlacement, getStrategicBuildingPriority } from "../../building/strategicBuildings";
import { getCompactFirstFactoryPlacement } from "../../building/firstFactoryPlacement";
import { getEconomyBuildingPriority } from "../../building/economyPlan";
import { getBrutalRefineryPlacement } from "../../building/baseStretchPlacement";
import { isDemandManagedPowerPlant } from "../../building/powerPlant";
import { selectAntiHeistBunkerSlamTile, selectOptimalDefenseMatrixTile } from "../../common/utilityEngine";
import { readStrategicSituation } from "../../../strategy/nationalComposition";
import { sp } from "../../../strategy/params";

const LATE_TECH_BUILDINGS = new Set(["GATECH", "NATECH", "GASPYSAT", "NAMISL", "NAIRON", "GAWEAT", "GACHRO"]);

function optionalDevelopment(option: TechnoRules, own: Record<string, number>): "refinery" | "factory" | "tech" | undefined {
    if (option.refinery && (own.GAREFN || own.NAREFN)) return "refinery";
    if (option.weaponsFactory && (own.GAWEAP || own.NAWEAP)) return "factory";
    if (LATE_TECH_BUILDINGS.has(option.name)) return "tech";
}

// Legacy mission encompassing the old "build queue" logic.
export class BaseBuildingMission extends Mission {
    constructor(
        private queueType: QueueType,
        logger: DebugLogger,
    ) {
        super(`building-mission-${queueTypeToName(queueType)}`, logger);
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        const options = context.player.production.getAvailableObjects(this.queueType);
        const playerData = context.game.getPlayerData(context.player.name);
        if (options.length === 0) {
            return noop();
        }

        const { game, matchAwareness } = context;
        const threatCache = matchAwareness.getThreatCache();
        const production = context.difficulty === "brutal" ? context.player.production.getQueueData(this.queueType) : undefined;
        const committedNames = new Set(production?.items.map(item => item.rules.name));
        const readyRefinery = production?.status === QueueStatus.Ready && production.items[0]?.rules.name === "NAREFN";
        const campaign = context.difficulty === "brutal" ? context.campaign : undefined;
        const situation = campaign && readStrategicSituation(game, playerData);
        const budgetPower = campaign?.intent === "develop" || campaign?.intent === "press";

        const optionWithPriority = options.map((option) => {
            const committed = committedNames.has(option.name);
            const development = !committed && situation ? optionalDevelopment(option, situation.own) : undefined;
            if (campaign && development) {
                const defer = campaign.development === undefined
                    ? campaign.intent === "defend" || campaign.intent === "recover"
                    : campaign.development !== development;
                // Production applies the shared forecast after it accounts for other queue proposals.
                const usesLedger = campaign.development === development && campaign.developmentForecastTicks !== undefined;
                const crossesReserve = !usesLedger && campaign.reserveCredits > 0 && playerData.credits - option.cost < campaign.reserveCredits;
                if (defer || crossesReserve) return { option, priority: 0, development };
            }
            const ordinaryPriority = this.getPriorityForBuildingOption(option, game, playerData, threatCache,
                context.difficulty, committed, budgetPower);
            const fundedTransition = campaign?.development === "refinery" && campaign.resourceTransition?.site?.name === option.name;
            return { option, priority: fundedTransition ? Math.max(ordinaryPriority, sp(game, playerData.name, 'economy.extraRefineryPriority')) : ordinaryPriority,
                development };
        });

        if (context.difficulty === "brutal") {
            // A large building with no legal site must not block smaller useful
            // buildings. Stable sorting preserves the API order for equal priorities.
            const candidates = optionWithPriority
                .filter((candidate) => candidate.priority > 0)
                .sort((a, b) => b.priority - a.priority);
            const committedIndex = candidates.findIndex(candidate => committedNames.has(candidate.option.name));
            if (committedIndex > 0 && candidates[0].priority <= candidates[committedIndex].priority * 2) {
                // Refresh the in-progress request before a similar-priority new
                // investment can make it decay and trigger a cancellation.
                candidates.unshift(candidates.splice(committedIndex, 1)[0]);
            }
            for (const candidate of candidates) {
                // New expansion should have a known safe resource site before spending on it.
                const site = campaign?.development === "refinery" &&
                    campaign.resourceTransition?.site?.name === candidate.option.name
                    ? campaign.resourceTransition.site : undefined;
                const location = site
                    ? (game.canPlaceBuilding(playerData.name, site.name, site.tile) ? site.tile : undefined)
                    : campaign?.development === "refinery" && candidate.development === "refinery"
                        ? getBrutalRefineryPlacement(game, playerData, candidate.option)
                        : this.getBestLocationForStructure(game, playerData, candidate.option, context.difficulty, readyRefinery);
                if (location) {
                    return buildStructureAtLocation(candidate.option.name, candidate.priority, location.rx, location.ry);
                }
            }
            return noop();
        }

        const bestOption = maxBy(optionWithPriority, (option) => option.priority);

        if (!bestOption || bestOption.priority === 0) {
            return noop();
        }

        const bestLocation = this.getBestLocationForStructure(game, playerData, bestOption.option);

        if (!bestLocation) {
            return noop();
        }

        return buildStructureAtLocation(bestOption.option.name, bestOption.priority, bestLocation.rx, bestLocation.ry);
    }

    getGlobalDebugText(): string | undefined {
        return undefined;
    }

    getPriority(): number {
        return 0;
    }

    private getPriorityForBuildingOption(
        option: TechnoRules,
        game: GameApi,
        playerStatus: PlayerData,
        threatCache: GlobalThreat | null,
        difficulty?: "normal" | "brutal",
        committed = false,
        budgetPower = false,
    ) {
        if (difficulty === "brutal") {
            const economyPriority = getEconomyBuildingPriority(game, playerStatus, option, committed);
            if (economyPriority !== undefined) return economyPriority;
            // A spare generator competes with the actual structure once production funds that structure.
            if (budgetPower && !committed && (playerStatus.power?.total ?? 0) > 0 && isDemandManagedPowerPlant(option)) return 0;
            const priority = getStrategicBuildingPriority(game, playerStatus, option, threatCache, committed);
            if (priority !== undefined) return priority;
        }
        if (BUILDING_NAME_TO_RULES.has(option.name)) {
            let logic = BUILDING_NAME_TO_RULES.get(option.name)!;
            return logic.getPriority(game, playerStatus, option, threatCache);
        } else {
            // Fallback priority when there are no rules.
            return (
                DEFAULT_BUILDING_PRIORITY - game.getVisibleUnits(playerStatus.name, "self", (r) => r == option).length
            );
        }
    }

    private getBestLocationForStructure(
        game: GameApi,
        playerData: PlayerData,
        objectReady: TechnoRules,
        difficulty?: "normal" | "brutal",
        readyRefinery = false,
    ): { rx: number; ry: number } | undefined {
        if (readyRefinery && objectReady.name === "NAREFN") {
            const site = getBrutalRefineryPlacement(game, playerData, objectReady, undefined, true);
            if (site) return site;
        }
        if (difficulty === "brutal" && objectReady.name === "GTGCAN") {
            return selectOptimalDefenseMatrixTile(game, playerData, objectReady) ?? getGrandCannonPlacement(game, playerData, objectReady);
        }
        if (difficulty === "brutal" && (objectReady.name === "GAPILL" || objectReady.name === "NALASR")) {
            const antiHeistTile = selectAntiHeistBunkerSlamTile(game, playerData, objectReady);
            if (antiHeistTile) return antiHeistTile;
            if (
                objectReady.name === "GAPILL" &&
                game.getVisibleUnits(playerData.name, "self", (r) => r.name === "GTGCAN").length > 0
            ) {
                const screenSite = selectOptimalDefenseMatrixTile(game, playerData, objectReady);
                if (screenSite) return screenSite;
            }
        }
        if (BUILDING_NAME_TO_RULES.has(objectReady.name)) {
            let logic = BUILDING_NAME_TO_RULES.get(objectReady.name)!;
            const location = logic.getPlacementLocation(game, playerData, objectReady, difficulty);
            return location ?? (difficulty === "brutal" ? getCompactFirstFactoryPlacement(game, playerData, objectReady) : undefined);
        } else {
            // fallback placement logic
            return getDefaultPlacementLocation(game, playerData, playerData.startLocation, objectReady);
        }
    }

    private handleBuildingReady(context: MissionContext, objectReady: TechnoRules) {
        const { game, player } = context;
        const { actions: actionsApi } = player;
        const playerData = game.getPlayerData(player.name);
        let location: { rx: number; ry: number } | undefined = this.getBestLocationForStructure(
            game,
            playerData,
            objectReady,
        );
        if (location !== undefined) {
            this.logger(
                `Completed (${queueTypeToName(this.queueType)}): ${objectReady.name}, placing at ${location.rx},${
                    location.ry
                }`,
            );
            actionsApi.placeBuilding(objectReady.name, location.rx, location.ry);
        } else {
            this.logger(`Completed (${queueTypeToName(this.queueType)}): ${objectReady.name} but nowhere to place it`);
        }
    }
}
