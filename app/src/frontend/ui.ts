/**
 * Typed facade over the @forge/react components Countersign uses.
 *
 * Why: @forge/react's generated prop types import ~40 @atlaskit/* packages (primitives, form,
 * section-message, ...) that aren't installed with it, so locally every prop resolves as required
 * and tsc rejects valid UI Kit code. These hand-written prop types follow the UI Kit docs for the
 * props we actually pass; rendering is verified on the dev site (P5-P8).
 */
import type React from "react";
import * as R from "@forge/react";

type Kids = { children?: React.ReactNode };
type C<P> = React.FC<P & Kids>;
type Space = "space.0" | "space.050" | "space.100" | "space.150" | "space.200" | "space.300" | "space.400";
export type InputEvent = { target: { value: string } };

export const Box = R.Box as unknown as C<{ padding?: Space }>;
export const Stack = R.Stack as unknown as C<{ space?: Space; alignInline?: "start" | "center" | "end" }>;
export const Inline = R.Inline as unknown as C<{ space?: Space; alignBlock?: "start" | "center" | "end" | "baseline"; spread?: "space-between" }>;
export const Text = R.Text as unknown as C<{ size?: "small" | "medium" | "large"; weight?: "regular" | "medium" | "semibold" | "bold" }>;
export const Heading = R.Heading as unknown as C<{ size: "xxlarge" | "xlarge" | "large" | "medium" | "small" | "xsmall" | "xxsmall" }>;
export const Code = R.Code as unknown as C<object>;
export const Lozenge = R.Lozenge as unknown as C<{ appearance?: "default" | "inprogress" | "moved" | "new" | "removed" | "success"; isBold?: boolean }>;
export const SectionMessage = R.SectionMessage as unknown as C<{ appearance?: "information" | "warning" | "error" | "success" | "discovery"; title?: string }>;
export const Button = R.Button as unknown as C<{ appearance?: "default" | "primary" | "subtle" | "link" | "warning" | "danger"; onClick?: () => void; isDisabled?: boolean }>;
export const ButtonGroup = R.ButtonGroup as unknown as C<object>;
export const Spinner = R.Spinner as unknown as C<{ label?: string; size?: "small" | "medium" | "large" }>;
export const Label = R.Label as unknown as C<{ labelFor: string }>;
export const Textfield = R.Textfield as unknown as C<{ id?: string; name?: string; value?: string; placeholder?: string; onChange?: (e: InputEvent) => void }>;
export const TextArea = R.TextArea as unknown as C<{ id?: string; name?: string; value?: string; isReadOnly?: boolean; onChange?: (e: InputEvent) => void }>;
export type Option = { label: string; value: string };
export const Select = R.Select as unknown as C<{ id?: string; options: Option[]; value?: Option; onChange?: (o: Option) => void }>;
export const Tabs = R.Tabs as unknown as C<{ id: string }>;
export const TabList = R.TabList as unknown as C<object>;
export const Tab = R.Tab as unknown as C<object>;
export const TabPanel = R.TabPanel as unknown as C<object>;

type Cell = { key: string; content: React.ReactNode };
export const DynamicTable = R.DynamicTable as unknown as C<{
  caption?: string;
  head?: { cells: Cell[] };
  rows?: Array<{ key: string; cells: Cell[] }>;
  emptyView?: React.ReactNode;
}>;

export { useProductContext } from "@forge/react";
export { default as ForgeReconciler } from "@forge/react";
