/*
    Agents: how much a model can take in

    Most AI servers say it themselves (llm.contextSize). This list is for the
    others, such as OpenAI and Google, and for when a server is not to be
    reached: the size in tokens, then the names that have it.

    A name stands for every model that begins with it, up to the next longer
    one, so "gpt-4" is not asked about gpt-4.1. Leave out what a shorter name
    already says. A name that is only the beginning of listed ones gets the
    smallest of their sizes. "." "-" "_" ":" are all the same, as are capitals.

    From https://models.dev (MIT License, Copyright (c) 2025 models.dev),
    read on 26 December 2026, plus families of older models that people run
    themselves.
*/

var AgentContexts = (function () {
    var UNKNOWN = 64000;        // for a model nobody knows

    var LIST = [
        // the 400,000 of GPT-5 are 272,000 of input and 128,000 of output
        // OpenAI
        "8192 gpt-4 | 16385 gpt-3.5-turbo gpt-35-turbo | 32768 gpt-4-32k | 128000 chatgpt-4o gpt-4-turbo gpt-4o gpt-5-chat-latest " +
        "gpt-5.1-chat-latest gpt-5.2-chat-latest gpt-5.3-codex-spark o1-mini o1-preview | 131072 gpt-oss-20b | 200000 codex o1 o3 " +
        "o4-mini | 272000 gpt gpt-5 gpt-5.1 gpt-5.2 gpt-5.3-codex gpt-5.4-mini gpt-5.4-nano gpt-5.5-instant gpt-5.6-cyber | 1047576 " +
        "gpt-4.1 | 1050000 gpt-5.4 gpt-5.5 gpt-5.6-luna gpt-5.6-sol gpt-5.6-terra gpt-6-sol",
        // Anthropic
        "100000 claude-2 | 200000 claude-3 claude-haiku-4-5 claude-opus-4-0 claude-sonnet-4-0 | 1000000 claude-fable-5 claude-haiku " +
        "claude-mythos-5 claude-opus claude-opus-4-6 claude-opus-4-7 claude-opus-4-8 claude-sonnet claude-sonnet-4-6",
        // Google
        "8192 gemma | 32768 gemma-3-1b gemma-3-270m | 131072 gemma-3-12b-it gemma-3-27b-it gemma-3-4b-it gemma-4-e4b-it | 262144 " +
        "diffusiongemma-26b-a4b-it gemma-4-12b-it gemma-4-26b-a4b-it gemma-4-31b-it | 1048576 deep-research-preview-04-2026 gemini",
        // Meta
        "4096 llama-2 | 8192 llama llama-3 | 16384 codellama | 128000 llama-3.1-8b-instruct llama-3.2-90b-vision-instruct " +
        "llama-3.3-70b-instruct | 131072 muse-glimmer-30b | 1000000 llama-4-maverick-17b-instruct | 1048576 muse-ember-1.0 " +
        "muse-glimmer-1.5 muse-spark-open muse-wonder-full | 10000000 llama-4-scout-17b-instruct",
        // Mistral
        "32768 codestral-22b-v0.1 mistral mistral-small-24b-instruct-2501 mixtral mixtral-8x7b-instruct-v0.1 | 65536 " +
        "mixtral-8x22b-instruct | 128000 codestral-2508 devstral-medium-2507 devstral-small-2507 ministral-3b mistral-large " +
        "mistral-nemo mistral-small-2506 mistral-small-3.1-24b-instruct pixtral-12b | 131072 magistral-small-2506 " +
        "ministral-8b-instruct-2410 mistral-medium-3 | 256000 codestral-latest mistral-small-2603 mistral-small-3.2-24b-instruct " +
        "mistral-small-latest | 262144 devstral-2512 devstral-medium-latest devstral-small-2 magistral-medium-latest ministral-14b " +
        "ministral-3-14b-instruct-2512 ministral-3-3b-instruct-2512 ministral-3-8b-instruct-2512 ministral-8b-2512 mistral-large-2512 " +
        "mistral-medium-2604 mistral-medium-3-5 mistral-medium-latest | 1048576 mistral-5-nano mistral-large-4 mistral-large-latest",
        // DeepSeek
        "16384 deepseek-coder | 128000 deepseek deepseek-r1 deepseek-v3.2 | 131072 deepseek-r1-0528-qwen3-8b deepseek-v3.1 | 163840 " +
        "deepseek-chat-v3.1 deepseek-r1-0528 deepseek-v3-0324 deepseek-v3.1-terminus deepseek-v3.2-exp | 1000000 deepseek-chat " +
        "deepseek-reasoner deepseek-v4-pro",
        // Alibaba
        "32768 qwen qwen-2 qwen-3 qwen2.5-coder-0.5b qwen3-8b | 65536 qwen3-omni-30b-a3b-thinking | 131072 qwen-vl-max " +
        "qwen2-5-vl-72b-instruct qwen2.5-72b-instruct qwen2.5-7b-instruct qwen2.5-coder-32b-instruct qwen3-14b qwen3-235b-a22b " +
        "qwen3-30b-a3b qwen3-32b qwen3-vl-235b-a22b-thinking qwq-plus | 262144 qwen3-235b-a22b-instruct-2507 " +
        "qwen3-235b-a22b-thinking-2507 qwen3-30b-a3b-instruct-2507 qwen3-coder-next qwen3-max qwen3-next-80b-a3b-instruct " +
        "qwen3-vl-30b-a3b-instruct qwen3-vl-8b-instruct qwen3-vl-flash qwen3-vl-plus qwen3.5-9b qwen3.6-27b qwen3.8-2.4t-a95b " +
        "qwen3.8-27b qwen3.8-flash-next | 1000000 qwen-flash qwen-plus qwen-turbo qwen3-coder-flash qwen3.5-flash qwen3.5-plus " +
        "qwen3.6-flash qwen3.6-plus qwen3.7-max qwen3.8-flash qwen3.8-max qwen4-max | 1048576 qwen3-coder-plus",
        // xAI
        "256000 grok-build-0.1 | 500000 grok-4.5 | 1000000 grok-4.20-0309-reasoning grok-4.3 | 2000000 grok-4-fast-reasoning " +
        "grok-4.1-fast",
        // Moonshot AI
        "131072 kimi-k2 | 262144 kimi-k2-0905 kimi-k2-thinking kimi-k2.5 kimi-k2.6 kimi-k2.7-code | 1048576 kimi-k2.8-preview kimi-k3",
        // Zhipu AI
        "65536 autoglm-phone-9b-multilingual glm-4.5v | 128000 glm-4-32b-0414-128k | 131072 glm-4.5 glm-4.6v | 202752 glm-4.6 glm-4.7 " +
        "glm-5 | 1000000 glm-5.2 glm-5.3 glm-5.4",
        // MiniMax
        "65536 minimax-m2-her | 204800 minimax-m2 | 1000000 minimax-m1-80k minimax-m3.1-flash minimax-m4 minimax-text-01",
        // Microsoft
        "4096 phi phi-3 phi-3-medium phi-3-mini | 16384 phi-4 | 32768 phi-4-reasoning | 65536 wizardlm-2-8x22b | 128000 " +
        "phi-3-medium-128k phi-3-mini-128k phi-3.5 phi-4-mini | 131072 phi-4-multimodal-instruct | 256000 mai-code-1-flash | 1050000 " +
        "mai-code-2",
        // NVIDIA
        "65536 nemotron-3.5-bolt-e4b | 128000 mistral-nemotron nemotron-mini-4b-instruct nemotron-nano-12b-v2-vl | 256000 " +
        "nemotron-3-nano-omni-30b-a3b-reasoning nemotron-cascade-2-30b-a3b | 262144 ising-calibration-1.5-31b " +
        "nemotron-3-super-120b-a12b nemotron-3.5-lightning | 1000000 nemotron-3-ultra-550b-a55b | 1048576 nemotron-3.5-super-120b-a12b",
        // Amazon
        "128000 nova-micro | 300000 nova-lite nova-pro | 1000000 nova-2-lite nova-premier | 1048576 ergo-1.0",
        // Cohere
        "8000 c4ai-aya-expanse-8b tiny-aya-fire | 16000 c4ai-aya-vision-8b | 128000 c4ai-aya-expanse-32b command-a-plus-05-2026 " +
        "command-a-vision-07-2025 | 256000 command-a north-mini-code-1-0",
        // Tencent
        "256000 hy3 | 1048576 hy4",
        // ByteDance
        "4000 seed-translation | 128000 ui-tars-1.5-7b | 131072 seed-character | 256000 seed-1-6 | 262144 seed-2.1-turbo | 524288 " +
        "seed-oss-36b-instruct | 1048576 coze-2.2-turbo seed-2.1-lite seed-2.1-pro seed-2.2-turbo seed-evolving",
        // Baidu
        "123000 ernie-4.5-vl-424b-a47b | 131072 cobuddy ernie-4.5-21b-a3b ernie-4.5-300b-a47b | 1048576 ernie-5.5-flash-preview " +
        "ernie-light-dt-1.0",
        // StepFun
        "32768 step-1o-turbo-vision | 256000 step-3.5-flash | 1000000 step-5",
        // Xiaomi
        "262144 mimo-v2-omni | 1048576 mimo-v2-pro mimo-v2.5 mimo-v2.6-pro",
        // IBM
        "8192 granite granite-3 | 128000 granite-3.1 granite-3.2 granite-3.3 | 131072 granite-4-h-small",
        // others
        "4096 allam-2-7b mythomax-l2-13b palmyra-vision-7b restyler-1 solar-10.7b-instruct-v1.0 | 6144 remm-slerp-l2-13b | 8192 " +
        "hermes-2-pro-llama-3-8b l3-lunaris-8b phocinae-largha-150m-v1 | 16384 mineru2.5-2509-1.2b molmo3-4b reka-edge | 32000 juice-1 " +
        "mercury-edit-2 olala-mini-7a1b | 32768 aion-rp-llama-3.1-8b levanto-sage-v1.4 lfm2-24b-a2b magnum-v4-72b moondream3.1-9b-a2b " +
        "perceptron-mk1 rnj-1-instruct skyfall-36b-v2 | 36864 perceptron-mk1.5 | 64000 jev-latest | 65536 apertus-8b clef reka-flash-3 " +
        "solar-pro2 | 128000 dolphin-mistral-24b-venice-edition gemma-sea-lion-v4-27b-it mercury-2 palmyra-x4 schematron-v2-turbo sonar " +
        "| 131000 toast-1 | 131072 aion-2.0 aion-3.0 arrow-2 asure-12b baichuan-m2-32b cydonia-24b-v4.1 dracarys-llama-3.1-70b-instruct " +
        "drex-v2.0 evon-v3.5 hermes-3-llama-3.1-70b hermes-4-405b l3.1-euryale-70b l3.3-euryale-70b lfm2.5-24b-a2b ling-3.0-tiny " +
        "minicpm5-1b ring-2.6-1t sarvam-105b solar-pro3 span-02 trinity-mini visionpsy2-850m | 139264 drex-v1.5 | 163840 " +
        "deepseek-tng-r1t2-chimera | 200000 sonar-pro | 256000 jamba-mini relace-search | 260000 mercury-2.5 | 262144 affine-i-9b " +
        "apertus-v1.5-8b apodex-1.1-mini clef-flash daisyrose-27b flint kat-coder-v2.5-dev laguna-m.1 lfm3-1.7b ling-3.0-flash " +
        "ling-3.1-flash ling-3.2-air lingsante-3.1-air-vl macaron-v1-tall mechvl-4b-rl minicpm-v-4.7-1b morph-v3-fast motif-3 " +
        "nex-n2-pro orion-pro ornith-1.0-9b pareto sakana-namazu ternary-bonsai-27b whittle-9b | 524288 inkling-2-mini-base " +
        "openpangu-2.0-pro solar-mini4 solar-pro4 trinity-large-preview | 1000000 fugu ling-3.1-flash-1019 ling-3.2-flash longcat-2.0 " +
        "mercury-3 palmyra-x5 viv-fast | 1024000 unslopnemo-12b | 1048576 beam-1.0-501b-a23b ember-1 inkling inkling-2-mini " +
        "inkling-2-small intellect-4 kolibri-1 laguna-s-2.1 macaron-v1-venti macaron-v1.1-venti orion-plus pareto-26.10 particle-1 " +
        "ripple-65b-preview sensenova-6.9-flash smaug-flash ultramarine-1-flash | 1050000 arrow-2-telos | 4194304 subq-savant-1.4"
    ];

    var known = null;           // [{parts, tokens}], made when it is first needed

    function split(name) { return String(name).toLowerCase().match(/[0-9]+|[a-z]+/g) || []; }

    function load() {
        known = [];
        LIST.join(" | ").split(" | ").forEach(function (group) {
            var names = group.split(" "), tokens = Number(names.shift());
            names.forEach(function (n) { known.push({parts: split(n), tokens: tokens}); });
        });
    }

    // The entry that shares the most parts with the name
    function match(parts) {
        for (var n = parts.length; n > 0; n--) {
            var exact = 0, least = 0;
            for (var i = 0; i < known.length; i++) {
                var k = known[i], same = 0;
                while (same < n && k.parts[same] === parts[same]) same++;
                if (same < n) continue;
                if (k.parts.length === n) exact = k.tokens;
                else if (!least || k.tokens < least) least = k.tokens;
            }
            if (exact || least) return exact || least;
        }
        return 0;
    }

    // The size of a model in tokens, 0 when it is not in the list
    function find(model) {
        if (!known) load();
        // "openai/gpt-5", "us.anthropic.claude-...", "hf.co/someone/Qwen3-8B-GGUF"
        var parts = split(String(model || "").replace(/^.*\//, ""));
        for (var i = 0; i < parts.length; i++) {
            var tokens = match(parts.slice(i));
            if (tokens) return tokens;
        }
        return 0;
    }

    // What the AI server says, else the list, else a guess. inUse is false when
    // the server may give the model less than that; it knows once it is loaded.
    function ask(llm, model) {
        var said = {tokens: 0, inUse: false}, listed;
        try { said = llm.contextSize(model); } catch (e) { /* not to be reached */ }
        if (said.tokens > 0) return {tokens: said.tokens, source: "server", inUse: said.inUse === true};
        listed = find(model);
        return {tokens: listed || UNKNOWN, source: listed ? "list" : "guess", inUse: true};
    }

    return {find: find, ask: ask, UNKNOWN: UNKNOWN};
})();
