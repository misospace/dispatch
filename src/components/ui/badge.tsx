"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

const BADGE_VARIANTS: Record<"default" | "secondary" | "destructive" | "outline", string | null> = {
  default: null,
  secondary: "ms-badge-secondary",
  destructive: "ms-badge-destructive",
  outline: "ms-badge-outline",
};

const Badge = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement> & { variant?: keyof typeof BADGE_VARIANTS }>(
  ({ className, variant = "default", ...props }, ref) => {
    return (
      <div
        ref={ref}
        className={cn("ms-badge", BADGE_VARIANTS[variant], className)}
        {...props}
      />
    );
  }
);
Badge.displayName = "Badge";

export { Badge };