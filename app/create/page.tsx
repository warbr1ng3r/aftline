import { CreateMarketForm } from "./create-market-form";

export default function CreateMarketPage() {
  return <main className="shell create-shell">
    <div className="intro">
      <h1>Create a PREDICT market</h1>
      <p>Commit a rule, choose when trading closes, and fund the market from your devnet wallet.</p>
    </div>
    <CreateMarketForm />
  </main>;
}
