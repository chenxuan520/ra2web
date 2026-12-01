import { expect, test } from "bun:test";
import { Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";
import type { SupabotContext } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/context";
import { ExpansionMissionFactory } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/expansionMission";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";

function expansionFixture() {
    const controller = new MissionController(() => {});
    const factory = new ExpansionMissionFactory();
    const own: { id: number; rules: { name: string; constructionYard?: boolean } }[] = [{ id: 1, rules: { name: "AMCV" } }];
    let tick = 8400;
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ startLocation: new Vector2(20, 40) }),
        getGeneralRules: () => ({ baseUnit: ["AMCV", "SMCV"] }),
        getVisibleUnits: (_name: string, side: string, filter: (rule: object) => boolean) =>
            side === "self" ? own.filter(object => filter(object.rules)).map(object => object.id) : [],
    };
    return {
        controller,
        addYard() { own.push({ id: 2, rules: { name: "GACNST", constructionYard: true } }); },
        addMcv() { own.push({ id: 3, rules: { name: "AMCV" } }); },
        at(nextTick: number) { tick = nextTick; },
        update(intent?: NonNullable<SupabotContext["campaign"]>["intent"], development?: NonNullable<SupabotContext["campaign"]>["development"],
            difficulty: "normal" | "brutal" = "brutal") {
            const context = {
                difficulty, game, player: { name: "bot" },
                campaign: intent ? { intent, development, reserveCredits: 0, incomePerTick: 0 } : undefined,
                matchAwareness: { getNextExpansionCandidates: () => [new Vector2(75, 48)], getThreatCache: () => null },
            } as unknown as SupabotContext;
            factory.maybeCreateMissions(context, controller, () => {});
            return controller.getMissions().map(mission => mission.getUniqueName());
        },
    };
}

test.each(["defend", "recover"] as const)("a late emergency MCV remains free for local deployment during %s", intent => {
    expect(expansionFixture().update(intent)).toEqual([]);
});

test("the only late MCV stays available for local recovery during a stale press plan", () => {
    expect(expansionFixture().update("press")).toEqual([]);
});

test("a campaign development commitment keeps a spare MCV out of remote expansion", () => {
    const f = expansionFixture();
    f.addYard();
    expect(f.update("develop", "refinery")).toEqual([]);
    expect(f.update("press")).toEqual(["expansion-mcv-1"]);
});

test("initial deployment and normal remote expansion remain available", () => {
    const opening = expansionFixture();
    opening.at(120);
    expect(opening.update("defend")).toEqual(["initial-deploy-mcv-1"]);
    expect(expansionFixture().update(undefined, undefined, "normal")).toEqual(["expansion-mcv-1"]);
});

test("a new defensive plan keeps the existing transit mission and leaves a newly free MCV out of it", () => {
    const f = expansionFixture();
    f.addYard();
    expect(f.update("press")).toEqual(["expansion-mcv-1"]);
    const previous = f.controller.getMissions()[0];
    previous.addUnit(1);
    f.addMcv();
    expect(f.update("defend")).toEqual(["expansion-mcv-1"]);
    expect(f.controller.getMissions()[0]).toBe(previous);
    expect(previous.getUnitIds()).toEqual([1]);
});
