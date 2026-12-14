/*
    Roofora - data.js

    Every static table of the game: time scale, roof items, floors, crops,
    goods, the tech tree, roof tiers, resident traits, jobs, policies,
    names and the friend cities. Gameplay code reads these and never
    hardcodes numbers that belong here.
*/

//One game minute lasts REAL_MS_PER_MIN real milliseconds at 1x speed, so a
//game day is 12 real minutes. Catch-up after the tab was closed is capped
//at three game days and runs in coarse steps.
export const TIME = {
    REAL_MS_PER_MIN: 500,
    DAY: 1440,
    CATCHUP_CAP: 3 * 1440,
    STEP: 2,
    START: 7 * 60
};

//Height of one building floor in world units (a tile is 1 x 1)
export const FLOOR_H = 0.8;

export const MAX_RESIDENTS = 18;

/*
    Roof items. Fields:
        cat      build palette category
        cost     what placing it takes (paid up front, refunded on cancel)
        work     build work in game minutes
        green    greenness it adds (crops add their own on top)
        beauty   how pleasant it is to be near (mood)
        plot     items that grow crops: which crop plot kind
        cap      water storage, catch: litres per hour of rain, pump: litres per hour
        cook     kitchen speed, hearty: can cook hearty meals
        seat     residents sit here at leisure and meals
        study    ideas per hour when studied at
        shade    shades crops within one tile during a heatwave
        light    glows at night
        solid    residents walk around it when they can
*/
export const ITEMS = {
    hatch: { name: "Roof hatch", cat: null, fixed: true, solid: true, desc: "Stairs down into the building. Residents come and go here." },

    planter: { name: "Planter box", cat: "grow", cost: { supplies: 4 }, work: 50, green: 0.3, beauty: 1, plot: "small", tech: "basics", desc: "A wooden box of soil for small crops and herbs." },
    bed: { name: "Raised bed", cat: "grow", cost: { supplies: 8 }, work: 110, green: 0.6, beauty: 1, plot: "bed", tech: "beds", desc: "A deep bed for tomatoes, beans and bigger crops. Yields more." },
    greenhouse: { name: "Greenhouse", cat: "grow", cost: { supplies: 26 }, work: 300, green: 1, beauty: 2, plot: "glass", solid: true, tech: "greenhouse", desc: "Grows any crop a little faster and shrugs off heat and pests." },
    treeplot: { name: "Fruit tree", cat: "grow", cost: { supplies: 12, seeds: 2 }, work: 120, green: 1.2, beauty: 3, plot: "tree", solid: true, shade: true, tech: "orchard", desc: "A young fruit tree in a big tub. Slow to start, fruits again and again." },

    barrel: { name: "Rain barrel", cat: "water", cost: { supplies: 5 }, work: 50, cap: 30, catch: 6, solid: true, tech: "basics", desc: "Holds 30 L and fills up when it rains." },
    tank: { name: "Water tank", cat: "water", cost: { supplies: 16 }, work: 160, cap: 120, catch: 14, solid: true, tech: "tanks", desc: "A big tank: 120 L of storage and a wide rain catcher." },
    windpump: { name: "Wind pump", cat: "water", cost: { supplies: 22 }, work: 220, pump: 2.2, solid: true, tech: "windpump", desc: "Lifts about 2 L an hour from the building mains, day and night." },

    stove: { name: "Camp stove", cat: "kitchen", cost: { supplies: 6 }, work: 70, cook: 1, solid: true, tech: "basics", desc: "A little stove under an awning. Cooks simple meals." },
    kitchen: { name: "Rooftop kitchen", cat: "kitchen", cost: { supplies: 20 }, work: 220, cook: 1.6, hearty: true, solid: true, beauty: 1, tech: "kitchen", desc: "A proper counter with a grill. Cooks faster and can make hearty meals." },
    compost: { name: "Compost bin", cat: "kitchen", cost: { supplies: 5 }, work: 50, solid: true, tech: "compost", desc: "Turns kitchen and garden scraps into compost that speeds up growing." },
    workbench: { name: "Workbench", cat: "kitchen", cost: { supplies: 6 }, work: 80, salvage: 4, solid: true, tech: "basics", desc: "Gatherers fix up old scrap here: about six more supplies a day." },

    bench: { name: "Bench", cat: "comfort", cost: { supplies: 3 }, work: 35, seat: true, beauty: 2, tech: "basics", desc: "A place to sit and watch the city." },
    table: { name: "Picnic table", cat: "comfort", cost: { supplies: 6 }, work: 60, seat: true, table: true, beauty: 2, tech: "kitchen", desc: "Meals taste better eaten together outdoors." },
    nook: { name: "Reading nook", cat: "comfort", cost: { supplies: 6 }, work: 70, seat: true, study: 1, beauty: 2, tech: "reading", desc: "A cushioned corner with a shelf. Residents study here for ideas." },
    hammock: { name: "Hammock", cat: "comfort", cost: { supplies: 5 }, work: 45, seat: true, fun: 1.5, beauty: 2, tech: "lights", desc: "The best place for an afternoon nap." },
    parasol: { name: "Parasol", cat: "comfort", cost: { supplies: 4 }, work: 30, shade: true, seat: true, beauty: 2, tech: "shade", desc: "Shades the crops around it during a heatwave." },
    pergola: { name: "Pergola", cat: "comfort", cost: { supplies: 14 }, work: 150, shade: true, seat: true, green: 0.8, beauty: 4, solid: true, tech: "shade", desc: "A wooden frame covered in vines. Shade, seats and greenery." },
    cafe: { name: "Rooftop cafe", cat: "comfort", cost: { supplies: 24 }, work: 240, seat: true, table: true, fun: 1.5, beauty: 4, light: true, solid: true, tech: "cafe", desc: "Little tables and a coffee cart. Neighbours linger and chat here." },
    telescope: { name: "Telescope", cat: "comfort", cost: { supplies: 18 }, work: 160, study: 2, nightStudy: true, beauty: 2, tech: "stars", desc: "Study under the stars: twice the ideas, at night only." },
    stage: { name: "Little stage", cat: "comfort", cost: { supplies: 20 }, work: 200, fun: 2, beauty: 3, light: true, solid: true, tech: "festival", desc: "Makes rooftop festivals more frequent and more fun." },

    pottedplant: { name: "Potted plant", cat: "nature", cost: { supplies: 2, seeds: 1 }, work: 20, green: 1, beauty: 2, tech: "basics", desc: "A leafy pot. Cheap greenery." },
    flowerbed: { name: "Flower bed", cat: "nature", cost: { supplies: 4, seeds: 2 }, work: 50, green: 2.2, beauty: 4, pollen: true, tech: "lawn", desc: "Colourful flowers. Bees love them." },
    beehive: { name: "Beehive", cat: "nature", cost: { supplies: 10 }, work: 100, green: 0.5, beauty: 1, bees: true, solid: true, tech: "bees", desc: "Crops within two tiles grow faster. Makes honey." },
    coop: { name: "Chicken coop", cat: "nature", cost: { supplies: 14 }, work: 140, eggs: true, beauty: 2, solid: true, tech: "chickens", desc: "Two hens who lay eggs for hearty meals." },
    pond: { name: "Pond", cat: "nature", cost: { supplies: 16 }, work: 180, green: 3.5, beauty: 6, solid: true, tech: "ponds", desc: "Still water, lily pads and the odd frog." },
    shadetree: { name: "Shade tree", cat: "nature", cost: { supplies: 16, seeds: 3 }, work: 160, green: 5.5, beauty: 5, shade: true, solid: true, tech: "bigtrees", desc: "A big leafy tree in a planter. The heart of a sky park." },
    birdbath: { name: "Bird bath", cat: "nature", cost: { supplies: 4 }, work: 40, green: 0.3, beauty: 3, birds: true, tech: "ponds", desc: "Brings birds to the roof." },

    lantern: { name: "Lantern post", cat: "decor", cost: { supplies: 2 }, work: 20, light: true, beauty: 1, tech: "decking", desc: "Warm light for evenings outside." },
    stringlights: { name: "String lights", cat: "decor", cost: { supplies: 3 }, work: 30, light: true, beauty: 3, tech: "lights", desc: "Fairy lights on two poles." },
    flags: { name: "Bunting", cat: "decor", cost: { supplies: 3 }, work: 25, beauty: 3, tech: "festival", desc: "Little flags that flutter in the wind." },

    //Gifts from friend cities: cosmetic, unlocked by friendship
    windchime: { name: "Copper wind chime", cat: "decor", cost: { supplies: 1 }, work: 15, beauty: 3, gift: true, desc: "A gift from Lindenrow. It sings in the breeze." },
    kite: { name: "Paper kite", cat: "decor", cost: { supplies: 1 }, work: 15, beauty: 3, gift: true, desc: "A gift from Saltmarsh Heights, tethered to a pole." },
    mosaicpot: { name: "Mosaic pot", cat: "decor", cost: { supplies: 1 }, work: 15, green: 0.8, beauty: 4, gift: true, desc: "A gift from Kiln Street, tiled in blue and gold." },
    stonefrog: { name: "Stone frog", cat: "decor", cost: { supplies: 1 }, work: 15, beauty: 3, gift: true, desc: "A gift from Mossgate. It looks very content." },
    birdhouse: { name: "Bird house", cat: "decor", cost: { supplies: 1 }, work: 15, beauty: 3, birds: true, gift: true, desc: "A little house on a post." },
    sundial: { name: "Sundial", cat: "decor", cost: { supplies: 1 }, work: 15, beauty: 3, gift: true, desc: "Always right, as long as it is sunny." },
    beanbag: { name: "Bean bag", cat: "decor", cost: { supplies: 1 }, work: 10, seat: true, fun: 1.3, beauty: 2, gift: true, desc: "Squashy and bright." }
};

//Old roof clutter that gatherers clear for supplies
export const JUNK = {
    crates: { name: "Old crates", supplies: 3, seeds: 1, work: 45 },
    acunit: { name: "Broken air conditioner", supplies: 4, work: 70 },
    rubble: { name: "Rubble", supplies: 2, work: 40 },
    pipes: { name: "Loose pipes", supplies: 3, work: 50 },
    dish: { name: "Old satellite dish", supplies: 3, work: 50 },
    tower: { name: "Rusty water tower", supplies: 8, work: 160 },
    antenna: { name: "Bent antenna", supplies: 2, work: 30 },
    vent: { name: "Disused vent", supplies: 2, work: 35 }
};

//Roof floor coverings. Changing a floor is immediate.
export const FLOORS = {
    concrete: { name: "Concrete", cost: {}, green: 0, beauty: 0, tech: "basics", desc: "Bare roof." },
    deck: { name: "Wood deck", cost: { supplies: 1 }, green: 0, beauty: 1, tech: "decking", desc: "Warm boards underfoot." },
    stone: { name: "Stone path", cost: { supplies: 1 }, green: 0, beauty: 1, tech: "decking", desc: "Pale paving stones." },
    grass: { name: "Lawn", cost: { supplies: 1, seeds: 1 }, green: 1, beauty: 1, tech: "lawn", desc: "Soft grass. Every lawn tile adds greenness." },
    clover: { name: "Clover meadow", cost: { supplies: 1, seeds: 1 }, green: 1.3, beauty: 2, gift: true, desc: "A gift from Mossgate: clover and tiny flowers." }
};

/*
    Crops. days: game days from seed to ripe. regrow: growth the plant
    returns to after a harvest (keeps fruiting) - missing means replant.
    yield: produce per harvest on a planter box (raised beds and the
    greenhouse add half again; trees always give their yield).
*/
export const CROPS = {
    lettuce: { name: "Lettuce", plots: ["small", "bed", "glass"], days: 0.8, yield: 3, seedBack: 1, green: 1, tech: "basics", kind: "leafy", color: "#8fd66a" },
    radish: { name: "Radish", plots: ["small", "bed", "glass"], days: 0.6, yield: 2, seedBack: 1, green: 0.8, tech: "basics", kind: "root", color: "#e0577a" },
    basil: { name: "Basil", plots: ["small", "bed", "glass"], days: 1.0, yield: 3, seedBack: 1, green: 1.1, tech: "herbs", kind: "herb", guard: true, color: "#4fb85c" },
    mint: { name: "Mint", plots: ["small", "bed", "glass"], days: 0.9, yield: 3, seedBack: 1, green: 1.1, regrow: 0.45, tech: "herbs", kind: "herb", color: "#6fd39a" },
    lavender: { name: "Lavender", plots: ["small", "bed"], days: 1.4, yield: 2, seedBack: 1, green: 1.4, regrow: 0.5, tech: "lawn", kind: "flower", guard: true, pollen: true, inedible: true, color: "#a98be0" },
    tomato: { name: "Tomato", plots: ["bed", "glass"], days: 1.6, yield: 4, seedBack: 1, green: 1.6, regrow: 0.5, tech: "beds", kind: "vine", color: "#f0604d" },
    beans: { name: "Beans", plots: ["bed", "glass"], days: 1.2, yield: 4, seedBack: 2, green: 1.5, tech: "beds", kind: "pole", color: "#6cbf4a" },
    strawberry: { name: "Strawberry", plots: ["small", "bed", "glass"], days: 1.5, yield: 3, seedBack: 1, green: 1.2, regrow: 0.55, tech: "berries", kind: "berry", fruit: true, color: "#ef4f62" },
    pepper: { name: "Pepper", plots: ["bed", "glass"], days: 2.0, yield: 4, seedBack: 1, green: 1.5, regrow: 0.5, tech: "greenhouse", kind: "bush", color: "#f5a23a" },
    pumpkin: { name: "Pumpkin", plots: ["bed", "glass"], days: 3.0, yield: 7, seedBack: 2, green: 1.8, tech: "greenhouse", kind: "gourd", color: "#f08c2e" },
    sunflower: { name: "Sunflower", plots: ["small", "bed"], days: 1.4, yield: 0, seedBack: 4, green: 1.6, tech: "gift", kind: "tall", inedible: true, pollen: true, color: "#f7cf3b" },
    apple: { name: "Apple tree", plots: ["tree"], days: 4, yield: 6, seedBack: 0, green: 3, regrow: 0.6, tech: "orchard", kind: "tree", fruit: true, produce: "apple", color: "#e8524f" },
    lemon: { name: "Lemon tree", plots: ["tree"], days: 4.5, yield: 5, seedBack: 0, green: 3, regrow: 0.6, tech: "orchard", kind: "tree", fruit: true, produce: "lemon", color: "#f5d73b" },
    fig: { name: "Fig tree", plots: ["tree"], days: 4, yield: 5, seedBack: 0, green: 3.2, regrow: 0.6, tech: "gift", kind: "tree", fruit: true, produce: "fig", color: "#8a5a9c" }
};

//Plot multipliers on a crop's yield
export const PLOT_YIELD = { small: 1, bed: 1.5, glass: 1.5, tree: 1 };

//Inventory goods (produce uses crop ids). Inedible goods are trade only.
export const GOODS = {
    lettuce: { name: "Lettuce", color: "#8fd66a" },
    radish: { name: "Radishes", color: "#e0577a" },
    basil: { name: "Basil", color: "#4fb85c" },
    mint: { name: "Mint", color: "#6fd39a" },
    lavender: { name: "Lavender", color: "#a98be0", inedible: true },
    tomato: { name: "Tomatoes", color: "#f0604d" },
    beans: { name: "Beans", color: "#6cbf4a" },
    strawberry: { name: "Strawberries", color: "#ef4f62", fruit: true },
    pepper: { name: "Peppers", color: "#f5a23a" },
    pumpkin: { name: "Pumpkins", color: "#f08c2e" },
    sunflower: { name: "Sunflowers", color: "#f7cf3b", inedible: true },
    apple: { name: "Apples", color: "#e8524f", fruit: true },
    lemon: { name: "Lemons", color: "#f5d73b", fruit: true },
    fig: { name: "Figs", color: "#8a5a9c", fruit: true },
    meal: { name: "Simple meals", color: "#e9b872", cooked: true },
    hearty: { name: "Hearty meals", color: "#d98b4a", cooked: true },
    jam: { name: "Jam jars", color: "#c8466b", crafted: true },
    honey: { name: "Honey", color: "#f2b33d", crafted: true },
    egg: { name: "Eggs", color: "#f4ead8" }
};

//Roof tiers of a building, from its greenness per roof tile
export const TIERS = [
    { id: 0, name: "Bare concrete", min: 0 },
    { id: 1, name: "Planters", min: 0.5 },
    { id: 2, name: "Gardens", min: 1.6 },
    { id: 3, name: "Orchards", min: 3.0 },
    { id: 4, name: "Sky park", min: 4.4 }
];

//Tech tiers open with city greenness
export const TECH_TIERS = [
    { tier: 1, name: "Planters", green: 0 },
    { tier: 2, name: "Gardens", green: 30 },
    { tier: 3, name: "Orchards", green: 120 },
    { tier: 4, name: "Sky parks", green: 300 }
];

export const TECH = [
    { id: "basics", tier: 1, name: "Rooftop basics", cost: 0, req: [], desc: "Planters, rain barrels, a camp stove, benches and a workbench." },
    { id: "herbs", tier: 1, name: "Herb corner", cost: 12, req: ["basics"], desc: "Basil and mint. Basil keeps pests away from its neighbours." },
    { id: "compost", tier: 1, name: "Composting", cost: 14, req: ["basics"], desc: "Compost bins. Crops planted with compost grow a quarter faster." },
    { id: "decking", tier: 1, name: "Decking", cost: 10, req: ["basics"], desc: "Wood decks, stone paths and lantern posts." },
    { id: "reading", tier: 1, name: "Reading nooks", cost: 12, req: ["basics"], desc: "A proper place to study. Ideas come much faster." },
    { id: "beds", tier: 2, name: "Raised beds", cost: 28, req: ["herbs"], desc: "Deep beds with tomatoes and beans." },
    { id: "tanks", tier: 2, name: "Water tanks", cost: 26, req: ["basics"], desc: "Big tanks that store and catch far more rain." },
    { id: "kitchen", tier: 2, name: "Shared kitchen", cost: 34, req: ["beds"], desc: "A rooftop kitchen, hearty meals and picnic tables." },
    { id: "berries", tier: 2, name: "Berry patch", cost: 30, req: ["beds"], desc: "Strawberries, and jam from spare fruit." },
    { id: "lawn", tier: 2, name: "Lawns and flowers", cost: 24, req: ["decking"], desc: "Lawn tiles, flower beds and lavender." },
    { id: "bees", tier: 2, name: "Beekeeping", cost: 40, req: ["lawn"], desc: "Beehives: faster crops nearby and jars of honey." },
    { id: "lights", tier: 2, name: "Evening lights", cost: 20, req: ["decking"], desc: "String lights and hammocks for long evenings." },
    { id: "orchard", tier: 3, name: "Orchards", cost: 66, req: ["berries"], desc: "Apple and lemon trees in big tubs." },
    { id: "greenhouse", tier: 3, name: "Greenhouses", cost: 76, req: ["tanks", "beds"], desc: "Glass houses, peppers and pumpkins." },
    { id: "chickens", tier: 3, name: "Hens", cost: 58, req: ["kitchen"], desc: "A chicken coop. Eggs make meals heartier." },
    { id: "windpump", tier: 3, name: "Wind pumps", cost: 56, req: ["tanks"], desc: "A steady trickle of water, rain or shine." },
    { id: "shade", tier: 3, name: "Shade", cost: 48, req: ["lights"], desc: "Parasols and pergolas keep crops cool in a heatwave." },
    { id: "ponds", tier: 4, name: "Ponds", cost: 104, req: ["windpump"], desc: "Ponds and bird baths." },
    { id: "bigtrees", tier: 4, name: "Shade trees", cost: 116, req: ["orchard"], desc: "Big leafy trees, the centre of every sky park." },
    { id: "cafe", tier: 4, name: "Rooftop cafe", cost: 104, req: ["chickens"], desc: "A cafe where neighbours linger and friendships grow." },
    { id: "festival", tier: 4, name: "Festival grounds", cost: 96, req: ["shade"], desc: "A little stage and bunting. More festivals." },
    { id: "stars", tier: 4, name: "Stargazing", cost: 96, req: ["reading"], desc: "A telescope for night time study." }
];

export const GREEN_MILESTONES = [15, 40, 75, 110, 150, 200, 275, 350, 450, 600, 800, 1000, 1300, 1700];

export const TRAITS = {
    earlybird: { name: "Early bird", desc: "Up with the sun and happiest in the morning.", wake: -2, sleep: -1.5 },
    nightowl: { name: "Night owl", desc: "Stays up late, sleeps in.", wake: 2, sleep: 2 },
    sleepyhead: { name: "Sleepyhead", desc: "Needs a little more sleep than most.", wake: 1, sleep: -0.5 },
    greenthumb: { name: "Green thumb", desc: "Plants just do better around them.", jobs: { water: 1.35, plant: 1.4, harvest: 1.3 }, yield: 1.15, growth: 1.1 },
    shy: { name: "Shy", desc: "Prefers quiet corners; chats less, studies well.", chat: 0.5, jobs: { study: 1.2 } },
    chatty: { name: "Chatty", desc: "Talks to everyone. Friends (and quarrels) come fast.", chat: 1.8 },
    restless: { name: "Restless", desc: "Quick on their feet, needs things to do.", work: 1.12, walk: 1.15, funDecay: 1.35 },
    cheerful: { name: "Cheerful", desc: "Sunny by default.", mood: 8 },
    foodie: { name: "Foodie", desc: "Loves a good meal, a fine cook.", jobs: { cook: 1.4 }, mealMood: 2 },
    handy: { name: "Handy", desc: "Good with tools.", jobs: { build: 1.5, repair: 1.5, gather: 1.2 } },
    bookish: { name: "Bookish", desc: "Always reading something.", jobs: { study: 1.6 } },
    rainlover: { name: "Rain lover", desc: "Grey skies make them smile.", rainMood: 6 }
};

export const TRAIT_CLASHES = [["earlybird", "nightowl", "sleepyhead"], ["shy", "chatty"]];

//Work types. order: tried in this order among equal priorities.
export const JOBS = [
    { id: "repair", name: "Repair", desc: "Fixes worn items and leaks." },
    { id: "water", name: "Water", desc: "Waters thirsty crops from the water store." },
    { id: "harvest", name: "Harvest", desc: "Picks ripe crops, eggs and honey." },
    { id: "plant", name: "Plant", desc: "Sows empty planters with their chosen crop." },
    { id: "build", name: "Build", desc: "Builds new items from blueprints." },
    { id: "cook", name: "Cook", desc: "Cooks meals (and jam) at the stove or kitchen." },
    { id: "gather", name: "Gather", desc: "Clears old clutter, salvages scrap, collects compost." },
    { id: "study", name: "Study", desc: "Reads and tinkers to earn ideas for the tech tree." }
];

export const POLICIES = {
    hours: {
        name: "Work hours",
        options: [
            { id: "relaxed", name: "Relaxed", desc: "9 to 4 with a long lunch. Happier, less done." },
            { id: "balanced", name: "Balanced", desc: "8 to 5 with lunch at noon." },
            { id: "busy", name: "Busy", desc: "7 to 6. More done, a little less cheer." }
        ],
        def: "balanced"
    },
    water: {
        name: "Watering",
        options: [
            { id: "sparing", name: "Sparing", desc: "Water only when soil is very dry. Saves water." },
            { id: "normal", name: "Normal", desc: "Water when the soil gets dry." },
            { id: "generous", name: "Generous", desc: "Keep soil moist. Faster growth, heat hurts less, uses more." }
        ],
        def: "normal"
    },
    reserve: {
        name: "Water reserve",
        options: [
            { id: "none", name: "None", desc: "Use every drop." },
            { id: "quarter", name: "A quarter", desc: "Keep a quarter of storage for dry spells. Only used when crops are wilting." },
            { id: "half", name: "Half", desc: "Keep half for dry spells. Heatwaves barely touch you." }
        ],
        def: "quarter"
    },
    meals: {
        name: "Meals",
        options: [
            { id: "simple", name: "Simple", desc: "Three vegetables make two simple meals." },
            { id: "hearty", name: "Hearty", desc: "Needs a kitchen. More ingredients, much happier residents." }
        ],
        def: "simple"
    },
    preserves: {
        name: "Spare fruit",
        options: [
            { id: "eat", name: "Eat it", desc: "Fruit goes into meals." },
            { id: "jam", name: "Make jam", desc: "Cooks turn spare fruit into jam for gifts and trade." }
        ],
        def: "eat"
    },
    upkeep: {
        name: "Upkeep",
        options: [
            { id: "broken", name: "Fix when broken", desc: "Only repair things that stopped working." },
            { id: "tidy", name: "Keep tidy", desc: "Repair early. Leaks and wind do much less." }
        ],
        def: "tidy"
    },
    pests: {
        name: "Pest care",
        options: [
            { id: "nature", name: "Let nature be", desc: "Pests move on by themselves after a couple of days." },
            { id: "pick", name: "Hand-pick", desc: "Gatherers pick pests off. Uses their time." },
            { id: "companion", name: "Companion planting", desc: "Fewer pests find you; crops grow a touch slower." }
        ],
        def: "pick"
    },
    evenings: {
        name: "Evenings",
        options: [
            { id: "quiet", name: "Quiet", desc: "Residents unwind on their own." },
            { id: "social", name: "Social", desc: "Residents seek each other out. Friendships grow faster." }
        ],
        def: "social"
    }
};

export const NAMES = [
    "Mina", "Theo", "Ines", "Kofi", "Hana", "Luca", "Priya", "Oskar", "Yara", "Ren", "Sol", "Ada",
    "Jun", "Noor", "Elio", "Wren", "Mateo", "Suki", "Bram", "Lena", "Ravi", "Iris", "Tomas", "Ama",
    "Kai", "Nell", "Ozan", "Fen", "Lio", "Maya", "Aiko", "Dara", "Emil", "Farah", "Gus", "Hugo",
    "Ilse", "Jonah", "Kira", "Leif", "Mara", "Nico", "Odette", "Pia", "Rosa", "Sami", "Tova", "Uma",
    "Vik", "Wanda", "Xavi", "Yusuf", "Zoe", "Aurel", "Bea", "Cyrus", "Dov", "Esme", "Femi", "Greta"
];

export const BUILDING_WORDS = [
    ["Maple", "Linden", "Fern", "Alder", "Birch", "Hazel", "Willow", "Cedar", "Rowan", "Elm", "Juniper",
        "Laurel", "Poplar", "Sorrel", "Thistle", "Clover", "Aspen", "Larch", "Holly", "Sage", "Quince", "Myrtle"],
    ["House", "Court", "Block", "Tower", "Flats", "Terrace", "Heights", "Row", "Lofts", "Yard"]
];

//Palette for residents
export const SKIN = ["#f3d2b5", "#e8b893", "#c98e65", "#a8704a", "#7c5236", "#f0c8a0"];
export const HAIR = ["#3b2b22", "#6b4630", "#1f1c1c", "#c99a55", "#8a3b25", "#d8d0c4", "#4a3a60"];
export const SHIRTS = ["#ef8a6f", "#6cb7e0", "#f2c14e", "#8ccf8e", "#c89be0", "#f39bb4", "#5fc2b2", "#e36d6d", "#7b8ce0", "#f0a35c"];
export const PANTS = ["#4b5563", "#3e5a78", "#6b5b4b", "#2f4f4f", "#5b4a6b"];

//Friend cities (all NPC for now). likes: goods that please them most.
export const FRIENDS = [
    {
        id: "lindenrow", name: "Lindenrow", host: "Odile", seed: 41, tint: "#79cfa0",
        blurb: "A quiet street of tall flats, famous for its herb terraces.",
        likes: ["basil", "mint", "lavender"], gifts: [{ at: 1, decor: "windchime" }, { at: 3, decor: "birdhouse" }]
    },
    {
        id: "saltmarsh", name: "Saltmarsh Heights", host: "Bao", seed: 77, tint: "#78b9dd",
        blurb: "Breezy towers by the old harbour. They grow whatever the wind allows.",
        likes: ["beans", "tomato", "pepper"], gifts: [{ at: 1, decor: "kite" }, { at: 3, decor: "sundial" }]
    },
    {
        id: "kiln", name: "Kiln Street", host: "Marisol", seed: 123, tint: "#e8a07a",
        blurb: "Potters and painters. Every roof has a mural and a teapot.",
        likes: ["jam", "honey", "strawberry"], gifts: [{ at: 1, decor: "mosaicpot" }, { at: 3, decor: "beanbag" }]
    },
    {
        id: "mossgate", name: "Mossgate", host: "Teodor", seed: 200, tint: "#9bc76a",
        blurb: "The oldest green roofs in the city, with a pond of real frogs.",
        likes: ["meal", "hearty", "egg"], gifts: [{ at: 1, decor: "stonefrog" }, { at: 2, floor: "clover" }, { at: 4, crop: "fig" }]
    }
];

export const FRIEND_LEVELS = [0, 10, 25, 45, 70, 100];

export const WEATHER = {
    clear: { name: "Sunny" },
    cloudy: { name: "Cloudy" },
    breezy: { name: "Breezy" },
    rain: { name: "Rain" },
    heat: { name: "Heatwave" },
    wind: { name: "Windy" },
    cold: { name: "Chilly" }
};
