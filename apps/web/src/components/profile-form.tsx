"use client";

import { useRef, useState } from "react";
import { DEGREE_OPTIONS, LANGUAGE_LEVELS, type Answer, type LanguageLevel, type Profile } from "@autoapply/db/types";
import { deleteGmailCredentials, deleteWorkdayCredentials, saveGmailCredentials, saveProfile, saveWorkdayCredentials, uploadResume } from "@/app/actions/settings";
import { Button, Card, Field, NoticeBar, Select, TextArea, TextInput, useSaver, YesNo } from "./ui";

const SUGGESTED_QUESTIONS = [
  "Why are you interested in this role?",
  "What are your salary expectations?",
  "How did you hear about us?",
  "Describe a project you are proud of.",
  "What is your notice period?",
];

const DECLINE = "Decline to self-identify";

export function ProfileForm({
  initialProfile,
  initialAnswers,
  resumeFileName,
  resumeHasText,
  workday,
  workdayAccounts,
  gmail,
}: {
  gmail: { enabled: boolean; email: string } | null;
  workday: { enabled: boolean; email: string; hasPassword: boolean } | null;
  workdayAccounts: { host: string; status: string }[];
  initialProfile: Profile;
  initialAnswers: Answer[];
  resumeFileName: string | null;
  resumeHasText: boolean;
}) {
  const [profile, setProfile] = useState(initialProfile);
  const [answers, setAnswers] = useState<Answer[]>(initialAnswers);
  const saver = useSaver();
  const uploader = useSaver();
  const fileRef = useRef<HTMLInputElement>(null);

  const set = <K extends keyof Profile>(key: K, value: Profile[K]) => setProfile((p) => ({ ...p, [key]: value }));
  const text = (key: keyof Profile) => ({
    value: (profile[key] as string) ?? "",
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      set(key, e.target.value as Profile[typeof key]),
  });
  const setEeo = (key: keyof Profile["eeo"], value: string) =>
    setProfile((p) => ({ ...p, eeo: { ...p.eeo, [key]: value } }));

  const unusedSuggestions = SUGGESTED_QUESTIONS.filter(
    (q) => !answers.some((a) => a.question.toLowerCase() === q.toLowerCase()),
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Your profile</h1>
        <p className="text-sm text-slate-500">
          Everything the AI knows about you comes from this page. It only fills in application fields from these
          facts, so the more complete this is, the fewer applications will need your attention.
        </p>
      </div>

      <Card id="resume-card" title="Resume" description="PDF works best: we extract the text so the AI can read it.">
        <form
          className="flex flex-col gap-3 sm:flex-row sm:items-center"
          onSubmit={async (e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const ok = await uploader.run(() => uploadResume(fd));
            if (ok && fileRef.current) fileRef.current.value = "";
          }}
        >
          <div className="flex-1 text-sm">
            {resumeFileName ? (
              <p>
                Current:{" "}
                <a href="/api/resume" target="_blank" className="font-medium text-brand-600 hover:underline">
                  {resumeFileName}
                </a>
                {!resumeHasText && (
                  <span className="ml-2 text-amber-600">(text not readable, so fill in your summary below)</span>
                )}
              </p>
            ) : (
              <p className="text-amber-700">No resume uploaded yet. Applications can't be submitted without one.</p>
            )}
          </div>
          <input
            ref={fileRef}
            name="resume"
            type="file"
            accept=".pdf,.docx,.txt,application/pdf,text/plain"
            required
            className="text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-3 file:py-2 file:text-sm file:font-medium file:text-brand-700 hover:file:bg-brand-100"
          />
          <Button type="submit" variant="secondary" disabled={uploader.pending}>
            {uploader.pending ? "Uploading…" : "Upload"}
          </Button>
        </form>
      </Card>

      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          const cleaned = { ...profile, languages: profile.languages.filter((l) => l.language.trim()) };
          void saver.run(() => saveProfile({ profile: cleaned, answers }));
        }}
      >
        <Card title="Contact & location">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name"><TextInput {...text("firstName")} autoComplete="given-name" /></Field>
            <Field label="Last name"><TextInput {...text("lastName")} autoComplete="family-name" /></Field>
            <Field label="Preferred name" hint="Optional"><TextInput {...text("preferredName")} /></Field>
            <Field label="Email for applications"><TextInput type="email" {...text("email")} autoComplete="email" /></Field>
            <Field label="Phone"><TextInput type="tel" {...text("phone")} autoComplete="tel" /></Field>
            <Field label="Legal address: street" hint="Your home address, as on official documents" className="sm:col-span-2">
              <TextInput placeholder="123 Main St" {...text("addressLine1")} autoComplete="address-line1" />
            </Field>
            <Field label="Apt / suite / unit" hint="Optional">
              <TextInput {...text("addressLine2")} autoComplete="address-line2" />
            </Field>
            <Field label="City"><TextInput {...text("city")} autoComplete="address-level2" /></Field>
            <Field label="State / province"><TextInput {...text("region")} autoComplete="address-level1" /></Field>
            <Field label="Country"><TextInput {...text("country")} autoComplete="country-name" /></Field>
            <Field label="Postal code"><TextInput {...text("postalCode")} autoComplete="postal-code" /></Field>
          </div>
        </Card>

        <Card title="Links">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="LinkedIn"><TextInput type="url" placeholder="https://linkedin.com/in/…" {...text("linkedinUrl")} /></Field>
            <Field label="GitHub"><TextInput type="url" placeholder="https://github.com/…" {...text("githubUrl")} /></Field>
            <Field label="Portfolio / website"><TextInput type="url" placeholder="https://…" {...text("portfolioUrl")} /></Field>
          </div>
        </Card>

        <Card title="Experience & eligibility">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Current / most recent title"><TextInput {...text("currentTitle")} /></Field>
            <Field label="Current / most recent company"><TextInput {...text("currentCompany")} /></Field>
            <Field label="Years of professional experience">
              <TextInput
                type="number"
                min={0}
                max={70}
                value={profile.yearsExperience ?? ""}
                onChange={(e) => set("yearsExperience", e.target.value === "" ? null : Number(e.target.value))}
              />
            </Field>
            <Field label="Work authorization" hint='e.g. "US citizen", "Green card", "F-1 OPT"'>
              <TextInput {...text("workAuthorization")} />
            </Field>
            <Field label="Will you now or in the future require visa sponsorship?">
              <YesNo value={profile.requiresSponsorship} onChange={(v) => set("requiresSponsorship", v)} />
            </Field>
            <Field label="Willing to relocate?">
              <YesNo value={profile.willingToRelocate} onChange={(v) => set("willingToRelocate", v)} />
            </Field>
            <Field label="Earliest start date / notice period" hint='e.g. "2 weeks notice"'>
              <TextInput {...text("earliestStartDate")} />
            </Field>
          </div>
          <Field
            className="mt-4"
            label="Professional summary"
            hint="A few sentences on your background and strengths. Used for matching and cover letters."
          >
            <TextArea rows={5} {...text("summary")} />
          </Field>
        </Card>

        <Card
          id="education-card"
          title="Education"
          description="Used to fill school, degree, major and graduation questions directly, without the AI."
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="School" hint="Current or most recent, spelled the way it usually appears">
              <TextInput placeholder="University of Toronto" {...text("school")} />
            </Field>
            <Field label="Degree">
              <Select value={profile.degree} onChange={(e) => set("degree", e.target.value)}>
                <option value="">Select…</option>
                {DEGREE_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Field of study / major">
              <TextInput placeholder="Computer Science" {...text("major")} />
            </Field>
            <Field label="Graduation date" hint="Expected or actual">
              <TextInput type="month" value={profile.graduationDate} onChange={(e) => set("graduationDate", e.target.value)} />
            </Field>
            <Field label="GPA" hint="Optional. AutoApply only enters a GPA when one is filled in here.">
              <TextInput placeholder="3.45/4.0" {...text("gpa")} />
            </Field>
          </div>
        </Card>

        <Card
          id="languages-card"
          title="Languages"
          description="Used for language sections and questions on applications. Include English."
        >
          <div className="space-y-3">
            {profile.languages.map((l, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <TextInput
                  className="min-w-0 flex-1"
                  placeholder="e.g. French"
                  value={l.language}
                  onChange={(e) =>
                    set("languages", profile.languages.map((x, j) => (j === i ? { ...x, language: e.target.value } : x)))
                  }
                />
                <Select
                  className="w-40"
                  value={l.level}
                  onChange={(e) =>
                    set(
                      "languages",
                      profile.languages.map((x, j) => (j === i ? { ...x, level: e.target.value as LanguageLevel } : x)),
                    )
                  }
                >
                  {LANGUAGE_LEVELS.map((lv) => (
                    <option key={lv} value={lv}>
                      {lv}
                    </option>
                  ))}
                </Select>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => set("languages", profile.languages.filter((_, j) => j !== i))}
                >
                  Remove
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="secondary"
              onClick={() => set("languages", [...profile.languages, { language: "", level: "Fluent" }])}
            >
              Add language
            </Button>
          </div>
        </Card>

        <Card
          id="answers-card"
          title="Answers to common questions"
          description="Reusable answers the AI adapts when an application asks something similar. When an application asks something new, the AI drafts an answer from your resume, profile and GitHub and saves it here for you to review."
        >
          <div className="space-y-4">
            {answers.some((a) => a.needsReview) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-200 bg-violet-50 px-3 py-2 text-sm text-violet-900">
                <span>
                  {answers.filter((a) => a.needsReview).length} AI-drafted answer
                  {answers.filter((a) => a.needsReview).length === 1 ? "" : "s"} to review. Edit anything that's off, then save.
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setAnswers((all) => all.map((x) => ({ ...x, needsReview: false })))}
                >
                  Mark all reviewed
                </Button>
              </div>
            )}
            {answers.map((a, i) => (
              <div
                key={i}
                className={a.needsReview ? "rounded-lg border border-violet-300 bg-violet-50/40 p-3" : "rounded-lg border border-slate-200 p-3"}
              >
                {a.source === "ai" && (
                  <div className="mb-2 flex items-center gap-2 text-xs">
                    <span className="rounded-full bg-violet-100 px-2 py-0.5 font-medium text-violet-800">
                      {a.needsReview ? "AI-drafted · needs review" : "AI-drafted · reviewed"}
                    </span>
                    {a.needsReview && (
                      <button
                        type="button"
                        className="text-violet-700 hover:underline"
                        onClick={() => setAnswers((all) => all.map((x, j) => (j === i ? { ...x, needsReview: false } : x)))}
                      >
                        Looks good
                      </button>
                    )}
                  </div>
                )}
                <div className="flex gap-2">
                  <TextInput
                    placeholder="Question"
                    value={a.question}
                    onChange={(e) =>
                      setAnswers((all) =>
                        all.map((x, j) => (j === i ? { ...x, question: e.target.value, needsReview: false } : x)),
                      )
                    }
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label="Remove question"
                    onClick={() => setAnswers((all) => all.filter((_, j) => j !== i))}
                  >
                    Remove
                  </Button>
                </div>
                <TextArea
                  className="mt-2"
                  rows={3}
                  placeholder="Your answer"
                  value={a.answer}
                  onChange={(e) =>
                    setAnswers((all) =>
                      all.map((x, j) => (j === i ? { ...x, answer: e.target.value, needsReview: false } : x)),
                    )
                  }
                />
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => setAnswers((a) => [...a, { question: "", answer: "", source: "user", needsReview: false }])}>
                + Add question
              </Button>
              {unusedSuggestions.map((q) => (
                <Button
                  key={q}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setAnswers((a) => [...a, { question: q, answer: "", source: "user", needsReview: false }])}
                >
                  + {q}
                </Button>
              ))}
            </div>
          </div>
        </Card>

        <Card
          title="Voluntary self-identification (EEO)"
          description="Optional. US employers often ask these. Whatever you enter here is used as-is, and the default is to decline."
        >
          <div className="grid gap-4 sm:grid-cols-2">
            {(
              [
                ["gender", "Gender"],
                ["race", "Race / ethnicity"],
                ["veteranStatus", "Veteran status"],
                ["disabilityStatus", "Disability status"],
              ] as const
            ).map(([key, label]) => (
              <Field key={key} label={label}>
                <TextInput value={profile.eeo[key]} placeholder={DECLINE} onChange={(e) => setEeo(key, e.target.value)} />
              </Field>
            ))}
          </div>
        </Card>

        <WorkdayAccountCard initial={workday} accounts={workdayAccounts} defaultEmail={profile.email} />
        <GmailCard initial={gmail} defaultEmail={workday?.email ?? profile.email} />

        <div className="sticky bottom-0 -mx-4 flex justify-end border-t border-slate-200 bg-slate-50/90 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
          <Button type="submit" disabled={saver.pending}>{saver.pending ? "Saving…" : "Save profile"}</Button>
        </div>
      </form>

      <NoticeBar notice={saver.notice ?? uploader.notice} onClose={() => { saver.clear(); uploader.clear(); }} />
    </div>
  );
}

function WorkdayAccountCard({
  initial,
  accounts,
  defaultEmail,
}: {
  initial: { enabled: boolean; email: string; hasPassword: boolean } | null;
  accounts: { host: string; status: string }[];
  defaultEmail: string;
}) {
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [email, setEmail] = useState(initial?.email ?? defaultEmail);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [ack, setAck] = useState(initial?.enabled ?? false);
  const saver = useSaver();
  const rules: [string, boolean][] = [
    ["8+ characters", password.length >= 8],
    ["lowercase", /[a-z]/.test(password)],
    ["uppercase", /[A-Z]/.test(password)],
    ["number", /[0-9]/.test(password)],
    ["special character", /[^A-Za-z0-9]/.test(password)],
  ];
  const mismatch = password !== "" && confirm !== "" && password !== confirm;

  return (
    <Card
      id="job-site-accounts"
      title="Job site accounts: Workday"
      description="Most big companies take applications through Workday, which needs an account per company. AutoApply can create those accounts and sign in for you, then fill the application."
    >
      <div className="space-y-4">
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Use a password made <strong>just for Workday</strong>, not your email password: the same one will be used on every
          company&apos;s Workday site. It&apos;s stored encrypted on this computer and never shown again.
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Email for Workday accounts">
            <TextInput type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </Field>
          <Field label={initial?.hasPassword ? "New password (leave blank to keep)" : "Password"}>
            <TextInput type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          </Field>
          <Field label="Confirm password">
            <TextInput type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          </Field>
        </div>
        {password && (
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {rules.map(([label, ok]) => (
              <span key={label} className={ok ? "text-emerald-700" : "text-slate-400"}>
                {ok ? "✓" : "○"} {label}
              </span>
            ))}
            {mismatch && <span className="text-red-600">Passwords don&apos;t match</span>}
          </p>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 accent-brand-600" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>
            I understand AutoApply will create Workday accounts in my name with this email and password, and agree to each
            company&apos;s account terms on my behalf. If a site asks for email verification or a captcha, it hands the tab to me.
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" className="accent-brand-600" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Use for Workday applications
          </label>
          <Button
            type="button"
            size="sm"
            disabled={saver.pending || mismatch || (!initial?.hasPassword && !password)}
            onClick={async () => {
              const ok = await saver.run(() =>
                saveWorkdayCredentials({ enabled, email, password: password || undefined, acknowledged: ack }),
              );
              if (ok) {
                setPassword("");
                setConfirm("");
              }
            }}
          >
            Save Workday login
          </Button>
          {initial?.hasPassword && (
            <>
              <span className="text-xs text-emerald-700">✓ Password saved (encrypted)</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (window.confirm("Delete the saved Workday login?")) void saver.run(deleteWorkdayCredentials);
                }}
              >
                Delete
              </Button>
            </>
          )}
        </div>
        {accounts.length > 0 && (
          <div className="text-xs text-slate-500">
            Workday accounts so far: {accounts.map((a) => `${a.host.split(".")[0]} (${a.status.replace("_", " ")})`).join(", ")}
          </div>
        )}
      </div>
      <NoticeBar notice={saver.notice} onClose={saver.clear} />
    </Card>
  );
}

function GmailCard({ initial, defaultEmail }: { initial: { enabled: boolean; email: string } | null; defaultEmail: string }) {
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [email, setEmail] = useState(initial?.email ?? defaultEmail);
  const [appPassword, setAppPassword] = useState("");
  const [ack, setAck] = useState(initial?.enabled ?? false);
  const saver = useSaver();
  return (
    <Card
      id="gmail-verification"
      title="Email verification: Gmail"
      description="Some Workday sites email you a link to verify a new account. With this on, AutoApply finds that email in your Gmail, opens the link, and signs in, so you don't have to."
    >
      <div className="space-y-4">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
          <li>
            Turn on{" "}
            <a className="text-brand-600 hover:underline" href="https://myaccount.google.com/signinoptions/twosv" target="_blank" rel="noreferrer">
              2-Step Verification
            </a>{" "}
            for your Google account (app passwords need it).
          </li>
          <li>
            Create an{" "}
            <a className="text-brand-600 hover:underline" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">
              app password
            </a>{" "}
            named &quot;AutoApply&quot; and paste the 16 letters below.
          </li>
        </ol>
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          An app password can read your whole mailbox. AutoApply only reads recent emails from Workday and only opens links
          to Workday&apos;s own sites; it never changes or deletes mail. It&apos;s stored encrypted on this computer, and you
          can revoke it any time in your Google account.
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Gmail address" hint="The inbox your Workday emails go to">
            <TextInput type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </Field>
          <Field label={initial ? "New app password (leave blank to keep)" : "App password"}>
            <TextInput
              type="password"
              placeholder="abcd efgh ijkl mnop"
              value={appPassword}
              onChange={(e) => setAppPassword(e.target.value)}
              autoComplete="off"
            />
          </Field>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 accent-brand-600" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I allow AutoApply to read Workday&apos;s verification emails in this Gmail account and open their links for me.</span>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" className="accent-brand-600" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Verify Workday accounts automatically
          </label>
          <Button
            type="button"
            size="sm"
            disabled={saver.pending || (!initial && !appPassword)}
            onClick={async () => {
              const ok = await saver.run(() =>
                saveGmailCredentials({ enabled, email, appPassword: appPassword || undefined, acknowledged: ack }),
              );
              if (ok) setAppPassword("");
            }}
          >
            {saver.pending ? "Checking with Gmail…" : "Save & test"}
          </Button>
          {initial && (
            <>
              <span className="text-xs text-emerald-700">✓ App password saved (encrypted)</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (window.confirm("Delete the saved Gmail app password?")) void saver.run(deleteGmailCredentials);
                }}
              >
                Delete
              </Button>
            </>
          )}
        </div>
      </div>
      <NoticeBar notice={saver.notice} onClose={saver.clear} />
    </Card>
  );
}
