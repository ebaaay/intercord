import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({ resolve: (name, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { changed, draftOf, mergeDraft, moved, newQuestion, previewOf, questionProblem, requirements, saveProblem, setupOf, stored, textError } = await import("../plugin/onboardingDraft.ts");
hooks.deregister();

const answer = { id: "4", title: "Arcade", description: "Coin-op", emoji: { name: "🕹️", animated: false }, channels: ["2", "3"] };
const question = { id: "3", title: "Games?", menu: false, single: true, required: true, joining: true, answers: [answer] };
const setup = { enabled: false, defaults: ["1", "2"], questions: [question] };
const base = draftOf(setup);
const edit = change => ({ ...base, questions: [{ ...base.questions[0], ...change }] });

test("a draft is what was read until something else would be saved", () => {
    assert.deepEqual(setupOf(base), setup);
    const spaced = edit({ title: " Games? ", answers: [{ ...base.questions[0].answers[0], title: "Arcade " }] });
    assert.deepEqual(setupOf(spaced), setup);
    for (const same of [spaced, { ...base, defaults: ["2", "1"] }]) assert.equal(changed(same, base), false);
    for (const other of [{ ...base, enabled: true }, { ...base, defaults: ["1"] }, { ...base, questions: [] }, edit({ title: "Play?" }), edit({ single: false }), edit({ required: false }), edit({ joining: false }), edit({ menu: true }),
        ...[{ title: "x" }, { description: "" }, { emoji: undefined }, { emoji: { id: "9", name: "🕹️", animated: false } }, { channels: ["2"] }].map(more => edit({ answers: [{ ...base.questions[0].answers[0], ...more }] }))
    ]) assert.equal(changed(other, base), true, JSON.stringify(other));
    assert.equal("description" in setupOf(edit({ answers: [{ ...base.questions[0].answers[0], description: "  " }] })).questions[0].answers[0], false);
});

test("a lost answer is recognized, also if new questions got their IDs", () => {
    const fresh = { ...question, id: undefined, answers: [{ ...answer, id: undefined }] };
    assert.equal(stored({ ...setup, questions: [fresh] }, { ...setup, revision: 5 }), true);
    assert.equal(stored({ ...setup, questions: [fresh, fresh] }, setup), false);
    assert.equal(stored({ ...setup, enabled: true }, setup), false);
});

test("two editors keep what each changed, and hear if both changed the questions", () => {
    const after = { ...base, defaults: ["5", "1"] }, mine = edit({ title: "Play?" });
    const apart = mergeDraft(mine, base, after);
    assert.deepEqual([apart.draft.defaults, apart.draft.questions[0].title, apart.left, apart.both], [["5", "1"], "Play?", true, false]);
    assert.equal(apart.text, "Someone else changed the default channels first.");
    const clash = mergeDraft(mine, base, edit({ title: "Games!" }));
    assert.deepEqual([clash.draft.questions[0].title, clash.both], ["Play?", true]);
    assert.equal(mergeDraft({ ...base, enabled: true }, base, edit({ title: "Games!" })).draft.questions[0].title, "Games!");
    const alike = mergeDraft(mine, base, mine);
    assert.deepEqual([alike.left, alike.both], [false, false]);
    assert.equal(mergeDraft(mine, base, base).text, "Someone else saved this first.");
});

test("channels are merged one by one, so that a hidden one that is back is not lost", () => {
    const list = (mine, before, after) => mergeDraft({ ...base, defaults: [...mine] }, { ...base, defaults: [...before] }, { ...base, defaults: [...after] }).draft.defaults.join("");
    assert.equal(list("13", "123", "1234"), "134", "removed here, back there");
    assert.equal(list("1235", "123", "12"), "125", "added here, hidden there");
    assert.equal(list("12", "123", "1235"), "125");
    assert.equal(list("123", "123", "3"), "3");
    const first = base.questions[0].answers[0], asked = channels => edit({ answers: [{ ...first, channels }] });
    const merged = mergeDraft({ ...asked(["2", "9"]), enabled: true }, asked(["2"]), asked(["2", "3"])).draft;
    assert.deepEqual([merged.questions[0].answers[0].channels, merged.enabled], [["2", "3", "9"], true]);
});

test("the missing channels are counted as the host counts them", () => {
    const channels = [..."12345678"].map((number, at) => ({ number, type: at < 4 ? "text" : at === 4 ? "forum" : at === 5 ? "voice" : "announcement" }));
    const count = defaults => { const { missing, missingWritable, met } = requirements(defaults, channels); return [missing, missingWritable, met]; };
    assert.deepEqual(count([]), [7, 5, false]);
    assert.deepEqual(count([..."123456"]), [1, 0, false]);
    assert.deepEqual(count([..."2345678"]), [0, 1, false]);
    assert.deepEqual(count([..."1234567"]), [0, 0, true]);
    assert.deepEqual(count([..."123456", "99"]), [1, 0, false], "a channel that is gone does not count");
    assert.match(saveProblem({ ...base, enabled: true }, channels), /can’t be on/);
    assert.equal(saveProblem({ ...base, enabled: true, defaults: [..."1234567"] }, channels), undefined);
    assert.equal(saveProblem(base, channels), undefined, "a draft can be saved while it is off");
});

test("nothing incomplete can be saved", () => {
    assert.equal(questionProblem(base.questions[0]), false);
    const first = base.questions[0].answers[0];
    for (const wrong of [newQuestion(), edit({ title: " " }).questions[0], edit({ title: "a".repeat(101) }).questions[0], edit({ answers: [] }).questions[0],
        ...[{ title: "" }, { title: "a".repeat(51) }, { description: "a".repeat(101) }, { channels: [] }, { title: "a\u202eb" }].map(more => edit({ answers: [first, { ...first, ...more }] }).questions[0])
    ]) assert.equal(questionProblem(wrong), true, JSON.stringify(wrong).slice(0, 100));
    assert.match(saveProblem({ ...base, questions: [base.questions[0], newQuestion()] }, []), /^Question 2 /);
    assert.deepEqual([textError("", 5, false), textError("", 5, true), textError("123456", 5, true)], [undefined, "Enter a text.", "Use at most 5 characters. An emoji counts as two or more."]);
});

test("the preview can show what has no ID or title yet, and each new one has its own key", () => {
    const [one, two] = [newQuestion(), newQuestion()], { questions } = previewOf({ ...base, questions: [one, two] });
    assert.notEqual(one.key, two.key);
    assert.deepEqual(questions.map(({ id, title }) => [id, title]), [[one.key, "Question"], [two.key, "Question"]]);
    assert.deepEqual(questions[0].answers.map(({ id, title }) => [id, title]), [[one.answers[0].key, "Answer"]]);
    assert.deepEqual([moved([1, 2, 3], 1, -1), moved([1, 2, 3], 1, 1)], [[2, 1, 3], [1, 3, 2]]);
});
