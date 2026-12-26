package webpage

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

/*
	convert.go

	HTML to Markdown, for reading rather than for layout: headings,
	paragraphs, lists, tables, code and links stay; emphasis, pictures
	without a description, forms and hidden parts go.
*/

const (
	minMainText = 200  // characters the main part needs to stand for the page
	maxIndent   = 8    // levels of lists and quotes that are indented
	maxLink     = 1000 // longer link targets are left out
	maxCode     = 2000 // longer inline code is plain text
)

// Document is a converted page
type Document struct {
	Title       string
	Description string
	Text        string // Markdown
}

// Never shown, or of no use as text
var skipped = map[atom.Atom]bool{
	atom.Head: true, atom.Script: true, atom.Style: true, atom.Noscript: true, atom.Template: true, atom.Svg: true, atom.Canvas: true,
	atom.Iframe: true, atom.Object: true, atom.Embed: true, atom.Audio: true, atom.Video: true, atom.Button: true, atom.Input: true,
	atom.Select: true, atom.Textarea: true, atom.Datalist: true, atom.Dialog: true,
}

// Classes of page furniture: the edit links and navigation boxes of
// MediaWiki, and what a page leaves out in print
var furniture = map[string]bool{"mw-editsection": true, "navbox": true, "noprint": true}

var blocks = map[atom.Atom]bool{
	atom.Address: true, atom.Article: true, atom.Aside: true, atom.Blockquote: true, atom.Body: true, atom.Center: true, atom.Dd: true,
	atom.Details: true, atom.Div: true, atom.Dl: true, atom.Dt: true, atom.Fieldset: true, atom.Figcaption: true, atom.Figure: true,
	atom.Footer: true, atom.Form: true, atom.H1: true, atom.H2: true, atom.H3: true, atom.H4: true, atom.H5: true, atom.H6: true,
	atom.Header: true, atom.Hgroup: true, atom.Hr: true, atom.Li: true, atom.Main: true, atom.Menu: true, atom.Nav: true, atom.Ol: true,
	atom.P: true, atom.Pre: true, atom.Section: true, atom.Summary: true, atom.Table: true, atom.Tbody: true, atom.Td: true,
	atom.Tfoot: true, atom.Th: true, atom.Thead: true, atom.Tr: true, atom.Ul: true,
}

var (
	spaces      = regexp.MustCompile(`[ \t\r\n\f\x{00a0}]+`)
	aroundBreak = regexp.MustCompile(` *\n[ \n]*`)
	hiddenStyle = regexp.MustCompile(`(?i)(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)`)
	codeClass   = regexp.MustCompile(`(?:^|\s)(?:language|lang|highlight-source)-([A-Za-z0-9_+#-]+)`)
)

type converter struct {
	base   *url.URL // links are relative to this
	page   string   // the address of the page, without fragment
	all    bool     // keep menus, headers and footers
	depth  int      // of lists and quotes
	inMain int      // inside main or article
	inLink bool     // broken pages have links inside links
	holds  map[*html.Node]bool
}

// Convert turns the source of a page into Markdown. address is where the page
// came from and may be nil.
func Convert(source string, address *url.URL) (*Document, error) {
	root, err := html.Parse(strings.NewReader(source))
	if err != nil {
		return nil, err
	}
	doc := &Document{}
	c := &converter{base: address, holds: map[*html.Node]bool{}}
	var body, main, article *html.Node
	articles := 0
	meta := map[string]string{}

	var scan func(n *html.Node) bool
	scan = func(n *html.Node) bool {
		if n.Type == html.ElementNode {
			switch n.DataAtom {
			case atom.Title:
				if doc.Title == "" && n.FirstChild != nil && n.Parent != nil && n.Parent.DataAtom == atom.Head {
					doc.Title = line(n.FirstChild.Data)
				}
			case atom.Meta:
				key := strings.ToLower(attr(n, "name") + attr(n, "property"))
				if meta[key] == "" {
					meta[key] = line(attr(n, "content"))
				}
			case atom.Base:
				if address != nil && attr(n, "href") != "" {
					if b, err := address.Parse(attr(n, "href")); err == nil {
						c.base = b
					}
				}
			case atom.Body:
				body = n
			case atom.Article:
				articles++
				article = n
			}
			if main == nil && (n.DataAtom == atom.Main || attr(n, "role") == "main") {
				main = n
			}
		}
		holds := false
		for k := n.FirstChild; k != nil; k = k.NextSibling {
			if scan(k) {
				holds = true
			}
		}
		if holds {
			c.holds[n] = true
		}
		return holds || n.Type == html.ElementNode && blocks[n.DataAtom]
	}
	scan(root)
	if address != nil {
		p := *address
		p.Fragment, p.RawFragment = "", ""
		c.page = p.String()
	}
	if doc.Title == "" {
		doc.Title = meta["og:title"]
	}
	if doc.Description = meta["description"]; doc.Description == "" {
		doc.Description = meta["og:description"]
	}
	if body == nil {
		return doc, nil
	}

	if main == nil && articles == 1 {
		main = article
	}
	if main != nil {
		doc.Text = c.children(main, true)
	}
	if len(doc.Text) < minMainText {
		if text := c.children(body, false); len(text) > len(doc.Text) {
			doc.Text = text
		}
	}
	if len(doc.Text) < minMainText {
		// a page that is all menu
		c.all = true
		if text := c.children(body, false); len(text) > len(doc.Text) {
			doc.Text = text
		}
	}
	return doc, nil
}

func (c *converter) children(n *html.Node, inMain bool) string {
	if inMain {
		c.inMain++
		defer func() { c.inMain-- }()
	}
	return c.flow(n, "\n\n")
}

func attr(n *html.Node, name string) string {
	for _, a := range n.Attr {
		if a.Namespace == "" && a.Key == name {
			return a.Val
		}
	}
	return ""
}

func (c *converter) skip(n *html.Node) bool {
	if n.Type != html.ElementNode {
		return n.Type != html.TextNode
	}
	if skipped[n.DataAtom] {
		return true
	}
	for _, a := range n.Attr {
		switch a.Key {
		case "hidden":
			return a.Val != "until-found"
		case "class":
			if !c.all {
				for _, class := range strings.Fields(a.Val) {
					if furniture[class] {
						return true
					}
				}
			}
		case "aria-hidden":
			if a.Val == "true" {
				return true
			}
		case "style":
			if hiddenStyle.MatchString(a.Val) {
				return true
			}
		case "role":
			if !c.all && (a.Val == "navigation" || a.Val == "contentinfo" || a.Val == "banner" || a.Val == "search") {
				return true
			}
		}
	}
	if c.all {
		return false
	}
	switch n.DataAtom {
	case atom.Nav, atom.Footer, atom.Aside:
		return true
	case atom.Header:
		return c.inMain == 0
	}
	return false
}

// flow renders the children of n: text between blocks becomes paragraphs,
// and everything is joined with sep
func (c *converter) flow(n *html.Node, sep string) string {
	var parts []string
	var text strings.Builder
	flush := func() {
		if t := paragraph(text.String()); t != "" {
			parts = append(parts, t)
		}
		text.Reset()
	}
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		if k.Type == html.ElementNode && (blocks[k.DataAtom] || c.holds[k] && k.DataAtom != atom.A) && !c.skip(k) {
			flush()
			if t := c.block(k, sep); strings.TrimSpace(t) != "" {
				parts = append(parts, t)
			}
			continue
		}
		c.inline(k, &text)
	}
	flush()
	return strings.Join(parts, sep)
}

func (c *converter) block(n *html.Node, sep string) string {
	switch n.DataAtom {
	case atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6:
		if t := c.inlineLine(n); t != "" {
			return strings.Repeat("#", int(n.Data[1]-'0')) + " " + t
		}
		return ""
	case atom.Pre:
		return code(n)
	case atom.Hr:
		return ""
	case atom.Ul, atom.Ol, atom.Menu:
		return c.list(n)
	case atom.Li:
		return c.indented(n, "- ", "  ")
	case atom.Blockquote:
		return c.indented(n, "> ", "> ")
	case atom.Table:
		return c.table(n, sep)
	case atom.Main, atom.Article:
		c.inMain++
		defer func() { c.inMain-- }()
	}
	return c.flow(n, sep)
}

// indented puts first in front of the first line of n and rest in front of
// the others
func (c *converter) indented(n *html.Node, first string, rest string) string {
	c.depth++
	t := c.flow(n, "\n")
	c.depth--
	if t == "" {
		return ""
	}
	if c.depth >= maxIndent {
		return t
	}
	return first + strings.ReplaceAll(t, "\n", "\n"+rest)
}

// languages tells the list of the languages of a page
func languages(n *html.Node) bool {
	items, translated := 0, 0
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		if k.DataAtom != atom.Li {
			continue
		}
		items++
		if a := child(k, atom.A); a != nil && attr(a, "hreflang") != "" {
			translated++
		}
	}
	return translated > 4 && translated*2 > items
}

func (c *converter) list(n *html.Node) string {
	if !c.all && languages(n) {
		return ""
	}
	var items []string
	number := 1
	if s, err := strconv.Atoi(attr(n, "start")); err == nil {
		number = s
	}
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		if k.Type != html.ElementNode || c.skip(k) {
			continue
		}
		mark := "- "
		if n.DataAtom == atom.Ol {
			mark = strconv.Itoa(number) + ". "
			number++
		}
		if k.DataAtom != atom.Li {
			mark = "  "
		}
		if t := c.indented(k, mark, "  "); t != "" {
			items = append(items, t)
		}
	}
	return strings.Join(items, "\n")
}

// table renders a table of data; one that only arranges the page becomes the
// content of its cells
func (c *converter) table(n *html.Node, sep string) string {
	var rows [][]*html.Node
	layout, wide := attr(n, "role") == "presentation", 0
	var collect func(p *html.Node)
	collect = func(p *html.Node) {
		for k := p.FirstChild; k != nil; k = k.NextSibling {
			if k.Type != html.ElementNode || c.skip(k) {
				continue
			}
			switch k.DataAtom {
			case atom.Thead, atom.Tbody, atom.Tfoot:
				collect(k)
			case atom.Tr:
				var row []*html.Node
				for d := k.FirstChild; d != nil; d = d.NextSibling {
					if d.Type == html.ElementNode && (d.DataAtom == atom.Td || d.DataAtom == atom.Th) && !c.skip(d) {
						row = append(row, d)
						layout = layout || c.arranges(d)
					}
				}
				if len(row) > 0 {
					rows = append(rows, row)
				}
				if len(row) > wide {
					wide = len(row)
				}
			}
		}
	}
	collect(n)
	if layout || wide < 2 {
		return c.flow(n, sep)
	}

	var out []string
	if caption := child(n, atom.Caption); caption != nil {
		if t := c.inlineLine(caption); t != "" {
			out = append(out, t, "")
		}
	}
	for i, row := range rows {
		cells := make([]string, len(row))
		for j, d := range row {
			cells[j] = strings.ReplaceAll(c.inlineLine(d), "|", `\|`)
		}
		out = append(out, "| "+strings.Join(cells, " | ")+" |")
		if i == 0 {
			out = append(out, "|"+strings.Repeat(" --- |", len(row)))
		}
	}
	return strings.Join(out, "\n")
}

// arranges tells a cell that holds a part of the page from one with a value
func (c *converter) arranges(cell *html.Node) bool {
	if !c.holds[cell] {
		return false
	}
	paragraphs := 0
	var look func(n *html.Node) bool
	look = func(n *html.Node) bool {
		for k := n.FirstChild; k != nil; k = k.NextSibling {
			switch k.DataAtom {
			case atom.Table, atom.Pre, atom.H1, atom.H2, atom.H3, atom.Article, atom.Section:
				return true
			case atom.P:
				paragraphs++
			}
			if paragraphs > 3 || look(k) {
				return true
			}
		}
		return false
	}
	return look(cell)
}

func child(n *html.Node, a atom.Atom) *html.Node {
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		if k.DataAtom == a {
			return k
		}
	}
	return nil
}

// inline adds n as running text
func (c *converter) inline(n *html.Node, out *strings.Builder) {
	if n.Type == html.TextNode {
		out.WriteString(spaces.ReplaceAllString(n.Data, " "))
		return
	}
	if c.skip(n) {
		return
	}
	switch n.DataAtom {
	case atom.Br:
		out.WriteString("\n")
		return
	case atom.Img:
		if alt := line(attr(n, "alt")); alt != "" {
			apart(out)
			out.WriteString("[image: " + alt + "]")
		}
		return
	case atom.Code, atom.Kbd, atom.Samp:
		if t := line(content(n, maxCode)); t != "" && len(t) <= maxCode && !strings.Contains(t, "`") {
			out.WriteString("`" + t + "`")
			return
		}
	case atom.A:
		c.link(n, out)
		return
	}
	block := blocks[n.DataAtom]
	if block {
		out.WriteString(" ")
	}
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		c.inline(k, out)
	}
	if block {
		out.WriteString(" ")
	}
}

// apart keeps a link from sticking to the one before
func apart(out *strings.Builder) {
	if s := out.String(); s != "" && (s[len(s)-1] == ')' || s[len(s)-1] == ']') {
		out.WriteString(" ")
	}
}

func (c *converter) inlineLine(n *html.Node) string {
	var b strings.Builder
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		c.inline(k, &b)
	}
	return line(b.String())
}

func (c *converter) link(n *html.Node, out *strings.Builder) {
	if c.inLink {
		for k := n.FirstChild; k != nil; k = k.NextSibling {
			c.inline(k, out)
		}
		return
	}
	var b strings.Builder
	c.inLink = true
	for k := n.FirstChild; k != nil; k = k.NextSibling {
		c.inline(k, &b)
	}
	c.inLink = false
	raw := b.String()
	text := line(raw)
	if text == "" {
		out.WriteString(" ")
		return
	}
	// the spaces around the words belong to the sentence
	if strings.TrimLeft(raw, " \n") != raw {
		out.WriteString(" ")
	}
	target := c.target(attr(n, "href"))
	switch {
	case target == "" || text == "#" || text == "\u00b6":
		if text != "#" && text != "\u00b6" {
			out.WriteString(text)
		}
	case target == text:
		out.WriteString(target)
	default:
		apart(out)
		out.WriteString("[" + text + "](" + target + ")")
	}
	if strings.TrimRight(raw, " \n") != raw {
		out.WriteString(" ")
	}
}

// target is the full address of a link, "" when it leads nowhere else
func (c *converter) target(href string) string {
	href = strings.TrimSpace(href)
	if href == "" || href[0] == '#' {
		return ""
	}
	u, err := url.Parse(href)
	if err != nil {
		return ""
	}
	if c.base != nil {
		u = c.base.ResolveReference(u)
	}
	if u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "mailto" {
		return ""
	}
	same := *u
	same.Fragment, same.RawFragment = "", ""
	if u.Fragment != "" && same.String() == c.page {
		return ""
	}
	t := strings.NewReplacer("(", "%28", ")", "%29", " ", "%20").Replace(u.String())
	if len(t) > maxLink {
		return ""
	}
	return t
}

// code renders pre as a code block, with its spaces
func code(n *html.Node) string {
	t := strings.Trim(clean(strings.ReplaceAll(content(n, 0), "\r\n", "\n")), "\n")
	if strings.TrimSpace(t) == "" {
		return ""
	}
	fence := "```"
	for strings.Contains(t, fence) {
		fence += "`"
	}
	class := attr(n, "class")
	if k := child(n, atom.Code); k != nil {
		class += " " + attr(k, "class")
	}
	language := ""
	if m := codeClass.FindStringSubmatch(class); m != nil {
		language = m[1]
	}
	return fence + language + "\n" + t + "\n" + fence
}

// content is the plain text below n, given up on after max bytes (0: never)
func content(n *html.Node, max int) string {
	var b strings.Builder
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		if max > 0 && b.Len() > max {
			return
		}
		if n.Type == html.TextNode {
			if max > 0 && len(n.Data) > max {
				b.WriteString(n.Data[:max+1])
				return
			}
			b.WriteString(n.Data)
		}
		if n.DataAtom == atom.Br {
			b.WriteString("\n")
		}
		for k := n.FirstChild; k != nil; k = k.NextSibling {
			walk(k)
		}
	}
	walk(n)
	return b.String()
}

// paragraph tidies running text, in which only br made line breaks
func paragraph(s string) string {
	s = strings.ReplaceAll(clean(s), "\u00a0", " ")
	for strings.Contains(s, "  ") {
		s = strings.ReplaceAll(s, "  ", " ")
	}
	return strings.TrimSpace(aroundBreak.ReplaceAllString(s, "\n"))
}

// line is text on one line
func line(s string) string {
	return strings.TrimSpace(spaces.ReplaceAllString(clean(s), " "))
}
