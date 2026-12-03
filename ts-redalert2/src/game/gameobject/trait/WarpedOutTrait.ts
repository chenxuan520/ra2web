import { NotifyWarpChange } from "@/game/gameobject/trait/interface/NotifyWarpChange";
import { NotifyTick } from "@/game/gameobject/trait/interface/NotifyTick";
import { NotifyWarpChange as NotifyWorldWarpChange } from "@/game/trait/interface/NotifyWarpChange";
export class WarpedOutTrait implements NotifyTick {
    private gameObject: any;
    private ticksWhenWarpedOut: boolean = true;
    private remainingTicks: number = 0;
    private invulnerable: boolean = false;
    constructor(gameObject: any) {
        this.gameObject = gameObject;
    }
    isActive(): boolean {
        return this.remainingTicks > 0;
    }
    setActive(active: boolean, invulnerable: boolean, context: any): void {
        const wasWarpedOut = this.isActive();
        this.remainingTicks = active ? Number.POSITIVE_INFINITY : 0;
        this.invulnerable = invulnerable;
        this.notifyChange(wasWarpedOut, context);
    }
    setTimed(ticks: number, invulnerable: boolean, context: any): void {
        const wasWarpedOut = this.isActive();
        this.remainingTicks = ticks;
        this.invulnerable = invulnerable;
        this.notifyChange(wasWarpedOut, context);
    }
    debugSetActive(active: boolean): void {
        this.remainingTicks = active ? Number.POSITIVE_INFINITY : 0;
    }
    private notifyChange(wasWarpedOut: boolean, context: any): void {
        const isWarpedOut = this.isActive();
        if (isWarpedOut !== wasWarpedOut && this.gameObject.isSpawned) {
            context.traits
                .filter(NotifyWorldWarpChange)
                .forEach(trait => {
                    trait[NotifyWorldWarpChange.onChange](this.gameObject, context, isWarpedOut);
                });
        }
        this.gameObject.traits
            .filter(NotifyWarpChange)
            .forEach(trait => {
                trait[NotifyWarpChange.onChange](this.gameObject, context, isWarpedOut);
            });
    }
    expire(context: any): void {
        const wasWarpedOut = this.isActive();
        this.remainingTicks = 0;
        this.notifyChange(wasWarpedOut, context);
    }
    isInvulnerable(): boolean {
        return this.isActive() && this.invulnerable;
    }
    [NotifyTick.onTick](gameObject: any, context: any): void {
        if (this.remainingTicks > 0) {
            this.remainingTicks--;
            if (this.remainingTicks <= 0) {
                this.notifyChange(true, context);
            }
        }
    }
    dispose(): void {
        this.gameObject = undefined;
    }
}
