import { BotContext } from "../../../game-api";
import { MatchAwareness } from "../awareness";
import { ActionBatcher } from "../mission/actionBatcher";
import type { BrutalCampaignPlan } from "../../strategy/campaignPlan";

export interface SupabotContext extends BotContext {
    readonly matchAwareness: MatchAwareness;
    readonly difficulty?: 'normal' | 'brutal';
    readonly campaign?: BrutalCampaignPlan;
}

export interface MissionContext extends SupabotContext {
    readonly actionBatcher: ActionBatcher;
}
