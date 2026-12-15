import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconX from "~icons/lucide/x";
import { Plan, type PlanStep } from "./ai-elements/plan.tsx";

/** One checklist entry of the live AI plan. Structurally matches the
 *  AppState's AiPlanItem so the host can thread `s.aiPlan().items` straight
 *  through without conversion. */
export interface AiPlanItemModel {
  done: boolean;
  text: string;
}

export interface AiPlanProps {
  items: AiPlanItemModel[];
  onClear: () => void;
  onToggleItem: (index: number) => void;
  /** While streaming, the first not-done item maps to a "running" step;
   *  without it every not-done item stays "pending". */
  streaming?: boolean;
}

/**
 * The live plan card: the AI Element `Plan` (mira preset) fed from the
 * checklist the model maintains (app__update_plan replaces the whole list
 * each call) and the user steers by checking items off. Pure view — the
 * host owns the plan state (AppState.aiPlan) and threads items + handlers
 * down; collapse lives in the `Plan`.
 */
export function AiPlan(props: AiPlanProps): JSX.Element {
  const steps = (): PlanStep[] => {
    let runningAssigned = false;
    return props.items.map((item) => {
      if (item.done) {
        return { title: item.text, status: "done" as const };
      }
      if (props.streaming === true && !runningAssigned) {
        runningAssigned = true;
        return { title: item.text, status: "running" as const };
      }
      return { title: item.text, status: "pending" as const };
    });
  };
  const doneCount = () => props.items.filter((item) => item.done).length;

  return (
    <Plan
      actions={
        <button
          aria-label={(useLocale(), m.ai_context_remove())}
          class="flex cursor-pointer items-center justify-center rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          title={(useLocale(), m.ai_context_remove())}
          type="button"
          onClick={() => props.onClear()}
        >
          <IconX height={12} width={12} />
        </button>
      }
      labels={{
        doneCount: (useLocale(), m.ai_plan_done_count({ done: doneCount(), total: props.items.length })),
      }}
      onToggleStep={(index) => props.onToggleItem(index)}
      steps={steps()}
      streaming={props.streaming}
      title={(useLocale(), m.ai_mode_plan())}
    />
  );
}
