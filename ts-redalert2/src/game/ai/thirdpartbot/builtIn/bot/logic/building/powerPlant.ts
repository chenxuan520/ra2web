import { GameApi, PlayerData, TechnoRules } from "../../../game-api";
import { AiBuildingRules, getDefaultPlacementLocation } from "./buildingRules";
import { GlobalThreat } from "../threat/threat";
import { getBrutalStretchPlacement } from "./baseStretchPlacement";

export function isDemandManagedPowerPlant(rules: TechnoRules): boolean {
    return rules.name === "GAPOWR" || rules.name === "NAPOWR";
}

export class PowerPlant implements AiBuildingRules {
    getPlacementLocation(
        game: GameApi,
        playerData: PlayerData,
        technoRules: TechnoRules,
        difficulty?: "normal" | "brutal",
    ): { rx: number; ry: number } | undefined {
        if (difficulty === "brutal") {
            return getBrutalStretchPlacement(game, playerData, technoRules);
        }
        return getDefaultPlacementLocation(game, playerData, playerData.startLocation, technoRules, false, 2);
    }

    getPriority(game: GameApi, playerData: PlayerData, technoRules: TechnoRules): number {
        if (playerData.power.total < playerData.power.drain) {
            return 100;
        } else if (playerData.power.total < playerData.power.drain + technoRules.power / 2) {
            return 20;
        } else {
            return 0;
        }
    }

    getMaxCount(
        game: GameApi,
        playerData: PlayerData,
        technoRules: TechnoRules,
        threatCache: GlobalThreat | null
    ): number | null {
        return null;
    }
}
