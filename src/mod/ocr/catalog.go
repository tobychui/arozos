package ocr

import "regexp"

// Language models are the "fast" LSTM models of tesseract-ocr/tessdata_fast
// (Apache-2.0), pinned to one commit so a download is always the same file.
// osd (orientation, legacy engine only) and equ (legacy only) are left out:
// this engine runs the LSTM models alone.
const (
	tessdataCommit = "87416418657359cb625c412a48b6e1d6d41c29bd"
	tessdataURL    = "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/" + tessdataCommit + "/"
)

// catalogEntry is a model that can be downloaded
type catalogEntry struct {
	Name string
	Size int64 //Bytes of the .traineddata file
}

// languageCodePattern matches tessdata model names: "eng", "chi_tra_vert"
var languageCodePattern = regexp.MustCompile(`^[a-z]{3}(_[a-z]{3,4})?(_vert|_old|_cyrl|_latn|_latf)?$`)

// ValidLanguageCode reports whether code is shaped like a tessdata model
// name. It keeps codes safe to use as file names.
func ValidLanguageCode(code string) bool {
	return languageCodePattern.MatchString(code)
}

var catalog = map[string]catalogEntry{
	"afr":          {"Afrikaans", 2652786},
	"amh":          {"Amharic", 5470094},
	"ara":          {"Arabic", 1432056},
	"asm":          {"Assamese", 2045427},
	"aze":          {"Azerbaijani", 3524799},
	"aze_cyrl":     {"Azerbaijani (Cyrillic)", 1943672},
	"bel":          {"Belarusian", 3692098},
	"ben":          {"Bengali", 855841},
	"bod":          {"Tibetan", 1966440},
	"bos":          {"Bosnian", 2498242},
	"bre":          {"Breton", 6335007},
	"bul":          {"Bulgarian", 1675212},
	"cat":          {"Catalan", 1146012},
	"ceb":          {"Cebuano", 716214},
	"ces":          {"Czech", 3795684},
	"chi_sim":      {"Chinese (Simplified)", 2469156},
	"chi_sim_vert": {"Chinese (Simplified, vertical)", 1927902},
	"chi_tra":      {"Chinese (Traditional)", 2366642},
	"chi_tra_vert": {"Chinese (Traditional, vertical)", 1824756},
	"chr":          {"Cherokee", 374944},
	"cos":          {"Corsican", 2299099},
	"cym":          {"Welsh", 2208919},
	"dan":          {"Danish", 2580059},
	"deu":          {"German", 1525436},
	"deu_latf":     {"German (Fraktur)", 6423052},
	"div":          {"Dhivehi", 1774535},
	"dzo":          {"Dzongkha", 449596},
	"ell":          {"Greek", 1419514},
	"eng":          {"English", 4113088},
	"enm":          {"Middle English", 3101551},
	"epo":          {"Esperanto", 4728393},
	"est":          {"Estonian", 4458101},
	"eus":          {"Basque", 5175921},
	"fao":          {"Faroese", 3439772},
	"fas":          {"Persian", 431500},
	"fil":          {"Filipino", 1841715},
	"fin":          {"Finnish", 7865732},
	"fra":          {"French", 1130365},
	"frm":          {"Middle French", 2024948},
	"fry":          {"Western Frisian", 1906018},
	"gla":          {"Scottish Gaelic", 3068307},
	"gle":          {"Irish", 1181824},
	"glg":          {"Galician", 2554555},
	"grc":          {"Ancient Greek", 2246328},
	"guj":          {"Gujarati", 1418394},
	"hat":          {"Haitian Creole", 1976902},
	"heb":          {"Hebrew", 961404},
	"hin":          {"Hindi", 1122751},
	"hrv":          {"Croatian", 4103348},
	"hun":          {"Hungarian", 5296273},
	"hye":          {"Armenian", 3463717},
	"iku":          {"Inuktitut", 2802266},
	"ind":          {"Indonesian", 1122661},
	"isl":          {"Icelandic", 2278973},
	"ita":          {"Italian", 2701314},
	"ita_old":      {"Italian (Old)", 3286123},
	"jav":          {"Javanese", 2982741},
	"jpn":          {"Japanese", 2471260},
	"jpn_vert":     {"Japanese (vertical)", 3037480},
	"kan":          {"Kannada", 3608331},
	"kat":          {"Georgian", 2524769},
	"kat_old":      {"Georgian (Old)", 423167},
	"kaz":          {"Kazakh", 4734644},
	"khm":          {"Khmer", 1446926},
	"kir":          {"Kyrgyz", 9928497},
	"kmr":          {"Kurmanji (Kurdish)", 3568615},
	"kor":          {"Korean", 1677415},
	"kor_vert":     {"Korean (vertical)", 1113715},
	"lao":          {"Lao", 6386744},
	"lat":          {"Latin", 3187463},
	"lav":          {"Latvian", 2717247},
	"lit":          {"Lithuanian", 3154896},
	"ltz":          {"Luxembourgish", 2606426},
	"mal":          {"Malayalam", 5275996},
	"mar":          {"Marathi", 2118233},
	"mkd":          {"Macedonian", 1600188},
	"mlt":          {"Maltese", 2308796},
	"mon":          {"Mongolian", 2137042},
	"mri":          {"Maori", 862973},
	"msa":          {"Malay", 1747801},
	"mya":          {"Burmese", 4640561},
	"nep":          {"Nepali", 1002911},
	"nld":          {"Dutch", 6050296},
	"nor":          {"Norwegian", 3610079},
	"oci":          {"Occitan", 6322087},
	"ori":          {"Odia", 1480066},
	"pan":          {"Punjabi", 497721},
	"pol":          {"Polish", 4765518},
	"por":          {"Portuguese", 1982756},
	"pus":          {"Pashto", 1772087},
	"que":          {"Quechua", 5026336},
	"ron":          {"Romanian", 2376323},
	"rus":          {"Russian", 3861738},
	"san":          {"Sanskrit", 12404677},
	"sin":          {"Sinhala", 1727413},
	"slk":          {"Slovak", 4427661},
	"slv":          {"Slovenian", 3003829},
	"snd":          {"Sindhi", 1694035},
	"spa":          {"Spanish", 2294433},
	"spa_old":      {"Spanish (Old)", 2894755},
	"sqi":          {"Albanian", 1874705},
	"srp":          {"Serbian", 2149931},
	"srp_latn":     {"Serbian (Latin)", 3281787},
	"sun":          {"Sundanese", 1369500},
	"swa":          {"Swahili", 2167651},
	"swe":          {"Swedish", 4167034},
	"syr":          {"Syriac", 2207208},
	"tam":          {"Tamil", 3237963},
	"tat":          {"Tatar", 1072896},
	"tel":          {"Telugu", 2769654},
	"tgk":          {"Tajik", 2602685},
	"tha":          {"Thai", 1072600},
	"tir":          {"Tigrinya", 378822},
	"ton":          {"Tongan", 947249},
	"tur":          {"Turkish", 4550554},
	"uig":          {"Uyghur", 2794272},
	"ukr":          {"Ukrainian", 3825102},
	"urd":          {"Urdu", 1398718},
	"uzb":          {"Uzbek", 6470703},
	"uzb_cyrl":     {"Uzbek (Cyrillic)", 1563501},
	"vie":          {"Vietnamese", 531275},
	"yid":          {"Yiddish", 545606},
	"yor":          {"Yoruba", 963400},
}
