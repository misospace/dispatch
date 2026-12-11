"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cn } from "@/lib/utils";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "destructive" | "outline" | "secondary" | "ghost" | "link";
  size?: "default" | "sm" | "lg" | "icon";
  asChild?: boolean;
}

const BUTTON_VARIANTS: Record<NonNullable<ButtonProps["variant"]>, string | null> = {
  default: null,
  destructive: "ms-btn-destructive",
  outline: "ms-btn-outline",
  secondary: "ms-btn-secondary",
  ghost: "ms-btn-ghost",
  link: "ms-btn-link",
};

const BUTTON_SIZES: Record<NonNullable<ButtonProps["size"]>, string | null> = {
  default: null,
  sm: "ms-btn-sm",
  lg: "ms-btn-lg",
  icon: "ms-btn-icon",
};

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp className={cn("ms-btn", BUTTON_VARIANTS[variant], BUTTON_SIZES[size], className)} ref={ref} {...props} />
    );
  }
);
Button.displayName = "Button";

export { Button };