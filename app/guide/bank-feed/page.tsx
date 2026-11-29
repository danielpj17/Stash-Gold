import type { ReactNode } from "react";
import Link from "next/link";
import CopyValue from "@/components/CopyValue";
import DashboardLayout from "@/components/DashboardLayout";
import { redirectUri } from "@/lib/plaid/api";
import { PLAID_USE_CASE } from "@/lib/plaidSignup";

export const metadata = {
  title: "Connecting your banks · Stash",
};

/**
 * The new-user guide to the bank feed: a free Plaid account of their own, then
 * Settings → Bank connections. The operator's side (env vars, migration,
 * PLAID_ALLOWED_EMAILS) is docs/plaid-setup.md — keep the two in step.
 */

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="text-white font-semibold text-lg mb-2">{title}</h2>
      <div className="space-y-3 text-sm text-gray-300 leading-relaxed">{children}</div>
    </section>
  );
}

function B({ children }: { children: ReactNode }) {
  return <strong className="text-white">{children}</strong>;
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-xs text-gray-400 border-l-2 border-charcoal-dark pl-3">{children}</p>;
}

/** A page inside Stash. */
function A({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="text-[#50C878] hover:brightness-110">
      {children}
    </Link>
  );
}

/** A page on Plaid's site, in a new tab so this guide stays open. */
function Ext({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-[#50C878] hover:brightness-110">
      {children}
    </a>
  );
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="list-decimal pl-5 space-y-2.5">{children}</ol>;
}

export default function BankFeedGuidePage() {
  // What Stash actually sends Plaid, so exactly what to allow there.
  const redirect = redirectUri();
  return (
    <DashboardLayout>
      <div className="max-w-2xl space-y-8 pb-12">
        <header className="space-y-2">
          <h1 className="text-white text-2xl font-semibold">Connecting your banks</h1>
          <p className="text-sm text-gray-400">
            Connect your checking, savings and credit cards once, and their transactions come into Stash on their
            own, usually within hours. Each bank account becomes a Stash account: rename it however you like, and
            it&apos;s the same account in Reconcile, on the dashboard and everywhere else. You don&apos;t need to set
            up accounts or statement formats first.
          </p>
          <p className="text-sm text-gray-400">
            Stash reads your banks through <B>Plaid</B>, the service most budgeting apps use. You&apos;ll make a free
            Plaid account of your own. Plan on about 20 minutes on a computer, plus a wait for Plaid to approve it.
          </p>
        </header>

        <Note>
          Open <A href="/settings#bank-connections">Settings → Bank connections</A> first. If you see a{" "}
          <B>Connect a bank</B> button, Plaid is already set up for your Stash: skip to part 2.
        </Note>

        <Section id="plaid" title="1. Your free Plaid account">
          <Steps>
            <li>
              <B>Sign up</B> at <Ext href="https://dashboard.plaid.com/signup">dashboard.plaid.com/signup</Ext> and
              verify your email. Plaid&apos;s site is written for companies building apps, and that&apos;s
              expected: Stash is the app. It asks two things:
              <ul className="list-disc pl-5 mt-1.5 space-y-1">
                <li>
                  <B>How you&apos;ll use Plaid:</B> choose <B>Personal</B>. Not <B>App user</B>: that&apos;s for
                  managing apps you&apos;ve already linked to your bank, and it gives you no keys.
                </li>
                <li>
                  <B>A name for your team:</B> anything you&apos;ll recognize, such as &quot;Jordan&apos;s Personal
                  Finances&quot;. Only you see it. Your bank&apos;s sign-in screens say &quot;Stash&quot;.
                </li>
              </ul>
            </li>
            <li>
              <B>Apply for the free Trial plan</B> at{" "}
              <Ext href="https://dashboard.plaid.com/trial-plan">dashboard.plaid.com/trial-plan</Ext>, once
              you&apos;re signed in to Plaid (it&apos;s also a button on Plaid&apos;s home page). It&apos;s free,
              uses your real bank data, and allows 10 bank connections. The form asks:
              <ul className="list-disc pl-5 mt-1.5 space-y-1.5">
                <li>
                  <B>A link</B> (website, GitHub, LinkedIn or project): Plaid has no business registration to go
                  on, so it uses this to see who&apos;s applying. Give this Stash&apos;s address, the project
                  you&apos;ll use Plaid with:
                  <span className="block mt-1">
                    <CopyValue path="" />
                  </span>
                  Your own LinkedIn profile works too.
                </li>
                <li>
                  <B>What you&apos;re building</B>, if it asks:
                  <span className="block mt-1">
                    <CopyValue text={PLAID_USE_CASE} />
                  </span>
                </li>
                <li>
                  <B>Which products</B>, if it asks: <B>Transactions</B> is the only one Stash uses.
                </li>
              </ul>
              <span className="block mt-1.5">
                Plaid also checks your identity. Most applications are approved right after that; if Plaid wants a
                closer look, it emails you within 2–3 business days.
              </span>
            </li>
            <li>
              <B>Let your banks send you back to Stash.</B> In Plaid, open{" "}
              <Ext href="https://dashboard.plaid.com/developers/api">Developers → API</Ext>, find{" "}
              <B>Allowed redirect URIs</B>, add this address exactly, and press <B>Save</B>:
              <span className="block mt-1.5">
                {redirect ? <CopyValue text={redirect} /> : <CopyValue path="/plaid/oauth" />}
              </span>
              <span className="block mt-1.5 text-gray-400">
                Banks such as Chase, Wells Fargo and Capital One sign you in on their own site, then return you to
                this address.
              </span>
            </li>
            <li>
              <B>Copy your keys</B> once the Trial is approved. Open{" "}
              <Ext href="https://dashboard.plaid.com/developers/keys">Developers → Keys</Ext> and copy two things:
              your <B>client ID</B>, and the <B>Production</B> secret (not the Sandbox one).
            </li>
            <li>
              <B>Paste them into Stash.</B> In <A href="/settings#bank-connections">Settings → Bank connections</A>,
              paste both, leave <B>Production (real banks)</B> selected, and press <B>Check and save</B>. Stash
              checks them with Plaid before saving. A <B>Connect a bank</B> button appears when they work.
            </li>
          </Steps>
          <Note>
            Stash stores the secret encrypted and never shows it again. Your connections count against your own
            Plaid plan, no one else&apos;s.
          </Note>
        </Section>

        <Section id="connect" title="2. Connect each bank">
          <p>
            Use a <B>computer&apos;s browser</B> for this, not the Stash app on your phone&apos;s Home Screen. A bank
            that signs you in on its own site can&apos;t send you back to the installed app.
          </p>
          <Steps>
            <li>
              In <A href="/settings#bank-connections">Settings → Bank connections</A>, press <B>Connect a bank</B>.
            </li>
            <li>
              In Plaid&apos;s window, find your bank and sign in. Your bank password goes to Plaid and your bank,
              never to Stash.
            </li>
            <li>Tick every account you want in Stash: checking, savings, credit cards.</li>
            <li>
              Back in Stash, press <B>Add all to Stash</B>. Each bank account becomes a Stash account named after it
              (for example &quot;Chase Total Checking&quot;), already marked as checking, savings or credit card.
            </li>
            <li>Do the same for each of your other banks and cards.</li>
          </Steps>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <B>Already have that account in Stash?</B> Don&apos;t add a second one. Choose the existing account from
              that bank account&apos;s list instead, so all its transactions stay together.
            </li>
            <li>
              <B>An account you don&apos;t want to track?</B> Choose <B>Don&apos;t import</B> from its list.
            </li>
            <li>
              <B>Venmo:</B> if Venmo appears in Plaid&apos;s list, connect it the same way. If it doesn&apos;t, Venmo&apos;s
              receipt emails can bring it in instead; see <A href="/guide/email-sync">Setting up email sync</A>.
            </li>
          </ul>
          <Note>
            The Trial plan allows 10 connections in total. One bank sign-in that shares several accounts counts as
            one. Disconnecting a bank doesn&apos;t give its connection back, so don&apos;t connect the same bank twice
            to test it.
          </Note>
        </Section>

        <Section id="names" title="3. Name your accounts">
          <p>
            Press the <B>pencil</B> next to any account in Bank connections to rename it, or rename it later under{" "}
            <A href="/reconcile">Reconcile</A> → ⋮ → <B>Accounts</B>. Renaming is always safe: the new name shows up
            everywhere at once, including New Expense, Reconcile, the dashboard and the iOS Shortcut.
          </p>
          <p>
            The first account you add becomes your <B>default</B>: where an expense goes when you log it without
            picking an account. To change it, press the star next to another account under Reconcile → ⋮ →{" "}
            <B>Accounts</B>.
          </p>
        </Section>

        <Section id="balances" title="4. Starting balances">
          <p>
            Stash brings in transactions from the day you connect onward, so tell it what each account holds now:
          </p>
          <Steps>
            <li>
              Open <A href="/reconcile">Reconcile</A> and tap the account.
            </li>
            <li>
              Press <B>Set balance</B>. Enter today&apos;s date and the bank&apos;s current balance. Bank connections
              shows it as &quot;Bank says…&quot; under each account.
            </li>
            <li>
              For a <B>credit card</B>, enter what you owe as a negative number: owing $250 is <B>-250</B>.
            </li>
          </Steps>
          <Note>
            If a balance ever drifts from the bank&apos;s, press Set balance again. It only corrects the balance;
            no transactions change.
          </Note>
        </Section>

        <Section id="live" title="5. Turn each bank on">
          <p>
            Each bank starts in <B>Shadow</B>. Stash reads every transaction and shows what it would have done, but
            adds nothing. Transactions read while in Shadow are never added later, even after you switch.
          </p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <B>Plaid is your only source</B> (you&apos;re new to Stash, have no email alerts set up, and don&apos;t
              log purchases by hand): switch each bank to <B>Live</B> right away, or the days spent in Shadow are
              missing.
            </li>
            <li>
              <B>Already logging by hand or using email sync:</B> keep Shadow for about a week. Then check the{" "}
              <A href="/settings/email-sync">Shadow report</A> for anything that would be added twice before you
              switch to Live.
            </li>
          </ul>
        </Section>

        <Section id="daily" title="6. Day to day">
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              New transactions arrive on their own, usually within hours. They arrive while still pending and update
              when they post. <B>Sync now</B> asks for them right away.
            </li>
            <li>
              Stash asks about each new merchant once in <A href="/categorize">To categorize</A>, then remembers.
            </li>
            <li>
              Every few months, or after you change a bank password, that bank shows <B>Sign in again</B>. Press it.
            </li>
            <li>
              <B>Disconnect</B> stops Stash from reading a bank. Transactions it already brought in stay.
            </li>
          </ul>
        </Section>

        <Section id="trouble" title="When something's off">
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <B>Check and save says the keys didn&apos;t work</B>: make sure you copied the Production secret, not
              Sandbox, and that Plaid has approved your Trial.
            </li>
            <li>
              <B>An error about the redirect URI</B>: the address from part 1, step 3 isn&apos;t saved in Plaid exactly
              as shown. It starts with https and has no slash at the end, and Plaid&apos;s page needs <B>Save</B>{" "}
              pressed. The error now quotes Plaid&apos;s own reason, which says what to fix.
            </li>
            <li>
              <B>Your bank isn&apos;t listed, or won&apos;t connect</B>: Plaid&apos;s Dashboard may show a step to
              finish for that bank. Finish it there, then try again.
            </li>
            <li>
              <B>The bank&apos;s sign-in didn&apos;t come back to Stash</B>: you were probably in the Home Screen app.
              Do it again from a browser.
            </li>
            <li>
              <B>Connected, but nothing shows up</B>: the first transactions take a few minutes to a few hours, and
              nothing from before the connection day is brought in. A bank still in Shadow adds nothing (part 5).
            </li>
            <li>
              <B>&quot;N waiting&quot; next to an account</B>: it isn&apos;t in Stash yet. Add it, pick an account for
              it, or choose Don&apos;t import.
            </li>
          </ul>
        </Section>
      </div>
    </DashboardLayout>
  );
}
