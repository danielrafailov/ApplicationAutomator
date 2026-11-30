"use client";

import { driver, type DriveStep } from "driver.js";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { markOnboardingComplete } from "@/app/actions/auth";

const STEPS: DriveStep[] = [
  {
    popover: {
      title: "Welcome to AutoApply 👋",
      description:
        "Here's a 30-second tour. AutoApply finds jobs that match you, scores them with AI, and fills out applications on your behalf.",
    },
  },
  {
    element: "#tab-profile",
    popover: {
      title: "1. Your profile",
      description:
        "Upload your resume and fill in the details employers ask for: contact info, work authorization, and answers to common questions. The AI only uses what you put here, so it won't invent facts about you.",
    },
  },
  {
    element: "#tab-preferences",
    popover: {
      title: "2. Job preferences",
      description:
        "Tell us which roles, locations and companies you're interested in, and what matters most to you. This controls which postings we look at.",
    },
  },
  {
    element: "#tab-settings",
    popover: {
      title: "3. Automation",
      description:
        "Turn the job search on, choose how picky the AI should be, and decide whether you approve each application (recommended) or let it apply automatically.",
    },
  },
  {
    element: "#tab-applications",
    popover: {
      title: "4. Track everything",
      description:
        "Every job we find shows up here with its match score, status and exactly what was submitted. Approve, dismiss or export to CSV.",
    },
  },
  {
    element: "#restart-tour",
    popover: {
      title: "That's it!",
      description: "You can replay this tour any time from here. Start with your profile →",
    },
  },
];

export function OnboardingTour({ autoStart }: { autoStart: boolean }) {
  const router = useRouter();
  const started = useRef(false);

  const start = useCallback(() => {
    const d = driver({
      showProgress: true,
      allowClose: true,
      overlayOpacity: 0.55,
      steps: STEPS,
      onDestroyed: () => {
        void markOnboardingComplete();
        if (autoStart) router.push("/dashboard/profile");
      },
    });
    d.drive();
  }, [autoStart, router]);

  useEffect(() => {
    if (autoStart && !started.current) {
      started.current = true;
      // wait a tick so the nav is laid out
      const t = setTimeout(start, 300);
      return () => clearTimeout(t);
    }
  }, [autoStart, start]);

  return (
    <button
      id="restart-tour"
      type="button"
      onClick={start}
      className="rounded-lg px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-100"
    >
      Take the tour
    </button>
  );
}
