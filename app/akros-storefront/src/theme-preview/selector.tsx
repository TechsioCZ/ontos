"use client";
// The DEV theme picker brings the UI kit's full brand data. Its own chunk loads only when the layout renders it.
import dynamic from "next/dynamic";

export const ThemePreviewSelector = dynamic<{ theme: string }>(async () => {
  const { ThemePreviewForm } = await import("./selector-form");
  return ThemePreviewForm;
});
