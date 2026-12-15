import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"

import IconCheckRaw from "~icons/lucide/check"
import IconCircleDashedRaw from "~icons/lucide/circle-dashed"
import IconFileCodeRaw from "~icons/lucide/file-code"
import IconFlaskConicalRaw from "~icons/lucide/flask-conical"
import IconXRaw from "~icons/lucide/x"

import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx"


// The package's ambient `~icons/*` types resolve props to `never` under
// `tsc -p packages/ui` (the pre-existing errors in ai-message.tsx and
// ui/select.tsx), so alias each icon to the props it actually receives:
// none here — the style-mira CSS sizes bare trace-icon SVGs.
type IconComponent = (props: { class?: string }) => JSX.Element
const IconCheck = IconCheckRaw as unknown as IconComponent
const IconCircleDashed = IconCircleDashedRaw as unknown as IconComponent
const IconFileCode = IconFileCodeRaw as unknown as IconComponent
const IconFlaskConical = IconFlaskConicalRaw as unknown as IconComponent
const IconX = IconXRaw as unknown as IconComponent
export type TestStatus = "passed" | "failed" | "skipped"

export interface TestCase {
  name: string
  status: TestStatus
  error?: string
  defaultOpen?: boolean
}

export interface TestSuite {
  name: string
  tests: TestCase[]
}

export interface TestResultsLabels {
  ran: string
  running: string
  failedToRun: string
  tests: string
  failed: string
  skipped: string
  skippedTest: string
}

const defaultLabels: TestResultsLabels = {
  ran: "Ran",
  running: "Running",
  failedToRun: "Failed to run",
  tests: "tests",
  failed: "failed",
  skipped: "skipped",
  skippedTest: "Skipped",
}

export interface TestResultsProps {
  suites?: TestSuite[]
  /** The command that produced (or is producing) the run, for the
   *  running/error line before any suite arrives. */
  command?: string
  /** `running`/`error` render a plain line; when omitted, the presence of
   *  suites means the run finished (`available`). */
  status?: "running" | "error" | "available"
  errorText?: string
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  class?: string
  labels?: Partial<TestResultsLabels>
}

interface Counts {
  total: number
  failed: number
  skipped: number
}

function countTests(tests: TestCase[]): Counts {
  return {
    total: tests.length,
    failed: tests.filter((test) => test.status === "failed").length,
    skipped: tests.filter((test) => test.status === "skipped").length,
  }
}

function formatCounts(counts: Counts, labels: TestResultsLabels): string {
  return [
    `${counts.total} ${labels.tests}`,
    counts.failed > 0 ? `${counts.failed} ${labels.failed}` : undefined,
    counts.skipped > 0 ? `${counts.skipped} ${labels.skipped}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ")
}

function TestRow(props: {
  test: TestCase
  labels: TestResultsLabels
}): JSX.Element {
  const icon = (): JSX.Element => {
    switch (props.test.status) {
      case "failed":
        return <IconX />
      case "skipped":
        return <IconCircleDashed />
      default:
        return <IconCheck />
    }
  }
  const title = (): string =>
    props.test.status === "skipped"
      ? `${props.labels.skippedTest} ${props.test.name}`
      : props.test.name

  return (
    <Show
      when={props.test.status === "failed"}
      fallback={
        <TraceLine>
          <TraceIcon>{icon()}</TraceIcon>
          <TraceTitle>{title()}</TraceTitle>
        </TraceLine>
      }
    >
      <TraceCollapsible defaultOpen={props.test.defaultOpen ?? true}>
        <TraceCollapsibleTrigger>
          <TraceLine status="error">
            <TraceIcon>{icon()}</TraceIcon>
            <TraceTitle>{title()}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <CodeBlock size="sm">
            <CodeBlockContent wrap class="max-h-64">
              {props.test.error}
            </CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Show>
  )
}

function SuiteRow(props: {
  suite: TestSuite
  labels: TestResultsLabels
}): JSX.Element {
  const counts = (): Counts => countTests(props.suite.tests)
  return (
    <TraceCollapsible defaultOpen={counts().failed > 0}>
      <TraceCollapsibleTrigger>
        <TraceLine status={counts().failed > 0 ? "error" : undefined}>
          <TraceIcon>
            <IconFileCode />
          </TraceIcon>
          <TraceTitle>
            {props.suite.name}, {formatCounts(counts(), props.labels)}
          </TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          <For each={props.suite.tests}>
            {(test) => <TestRow test={test} labels={props.labels} />}
          </For>
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/**
 * A test run: a summary line counting the run, suites open when they hold a
 * failure, and each failure open on its error. Before suites arrive,
 * `status="running"`/`"error"` renders the run's plain line, as in Tool.
 */
export function TestResults(props: TestResultsProps): JSX.Element {
  const labels = (): TestResultsLabels => ({ ...defaultLabels, ...props.labels })
  const suites = (): TestSuite[] => props.suites ?? []
  const summary = (): Counts =>
    countTests(suites().flatMap((suite) => suite.tests))
  const pending = (): boolean =>
    props.status === "running" || props.status === "error"
  const pendingTitle = (): string => {
    const verb =
      props.status === "running" ? labels().running : labels().failedToRun
    return props.command?.trim()
      ? `${verb} ${props.command.trim()}`
      : verb
  }

  return (
    <Trace class={props.class}>
      <Show
        when={!pending()}
        fallback={
          <>
            <TraceLine status={props.status === "running" ? "running" : "error"}>
              <TraceIcon>
                <IconFlaskConical />
              </TraceIcon>
              <TraceTitle>{pendingTitle()}</TraceTitle>
            </TraceLine>
            <Show when={props.status === "error" && props.errorText?.trim()}>
              <p class="font-mono text-xs text-destructive whitespace-pre-wrap">
                {props.errorText}
              </p>
            </Show>
          </>
        }
      >
        <Show
          when={suites().length > 0}
          fallback={
            <TraceLine>
              <TraceIcon>
                <IconFlaskConical />
              </TraceIcon>
              <TraceTitle>
                {labels().ran} {formatCounts(summary(), labels())}
              </TraceTitle>
            </TraceLine>
          }
        >
          <TraceCollapsible
            open={props.open}
            onOpenChange={props.onOpenChange}
            defaultOpen={props.defaultOpen ?? summary().failed > 0}
          >
            <TraceCollapsibleTrigger>
              <TraceLine status={summary().failed > 0 ? "error" : undefined}>
                <TraceIcon>
                  <IconFlaskConical />
                </TraceIcon>
                <TraceTitle>
                  {labels().ran} {formatCounts(summary(), labels())}
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <Trace>
                <For each={suites()}>
                  {(suite) => <SuiteRow suite={suite} labels={labels()} />}
                </For>
              </Trace>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Show>
      </Show>
    </Trace>
  )
}
