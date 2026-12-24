package ldapserver

import "strings"

/*
	schema.go

	The attributes and object classes this server knows. A filter on an
	attribute that is not listed is "undefined" (RFC 4511, 4.5.1.7), so a
	mistyped name inside a "not" lets nobody in.
*/

type syntax int

const (
	syntaxText    syntax = iota //Compared without case
	syntaxExact                 //Compared as it is
	syntaxInteger               //Compared as a number
	syntaxName                  //A distinguished name
)

type attributeType struct {
	oid    string
	names  []string //The first is the one sent to clients
	syntax syntax
	single bool
}

var attributeTypes = []attributeType{
	{"2.5.4.0", []string{"objectClass"}, syntaxText, false},
	{"2.5.4.3", []string{"cn", "commonName"}, syntaxText, false},
	{"2.5.4.4", []string{"sn", "surname"}, syntaxText, false},
	{"2.5.4.42", []string{"givenName", "gn"}, syntaxText, false},
	{"2.5.4.10", []string{"o", "organizationName"}, syntaxText, false},
	{"2.5.4.11", []string{"ou", "organizationalUnitName"}, syntaxText, false},
	{"2.5.4.13", []string{"description"}, syntaxText, false},
	{"2.5.4.31", []string{"member"}, syntaxName, false},
	{"2.5.4.35", []string{"userPassword"}, syntaxExact, false},
	{"0.9.2342.19200300.100.1.1", []string{"uid", "userid"}, syntaxText, false},
	{"0.9.2342.19200300.100.1.3", []string{"mail", "rfc822Mailbox"}, syntaxText, false},
	{"0.9.2342.19200300.100.1.25", []string{"dc", "domainComponent"}, syntaxText, true},
	{"2.16.840.1.113730.3.1.241", []string{"displayName"}, syntaxText, true},
	{"1.3.6.1.1.1.1.0", []string{"uidNumber"}, syntaxInteger, true},
	{"1.3.6.1.1.1.1.1", []string{"gidNumber"}, syntaxInteger, true},
	{"1.3.6.1.1.1.1.2", []string{"gecos"}, syntaxText, true},
	{"1.3.6.1.1.1.1.3", []string{"homeDirectory"}, syntaxExact, true},
	{"1.3.6.1.1.1.1.4", []string{"loginShell"}, syntaxExact, true},
	{"1.3.6.1.1.1.1.12", []string{"memberUid"}, syntaxText, false},
	{"1.2.840.113556.1.2.102", []string{"memberOf"}, syntaxName, false},
	{"1.2.840.113556.1.4.221", []string{"sAMAccountName"}, syntaxText, true},
	{"1.3.6.1.1.16.4", []string{"entryUUID"}, syntaxText, true},
	{"1.3.6.1.1.20", []string{"entryDN"}, syntaxName, true},
	{"2.5.18.10", []string{"subschemaSubentry"}, syntaxName, true},
	{"2.5.18.9", []string{"hasSubordinates"}, syntaxText, true},

	//Never sent. Other servers mark closed accounts with these and many apps
	//ask to leave such accounts out; ArozOS has none, so nothing is left out.
	{"1.2.840.113556.1.4.8", []string{"userAccountControl"}, syntaxInteger, true},
	{"2.16.840.1.113730.3.1.610", []string{"nsAccountLock"}, syntaxText, true},
}

var objectClasses = []string{
	"( 2.5.6.0 NAME 'top' ABSTRACT MUST objectClass )",
	"( 2.5.6.5 NAME 'organizationalUnit' SUP top STRUCTURAL MUST ou MAY description )",
	"( 2.5.6.4 NAME 'organization' SUP top STRUCTURAL MUST o MAY description )",
	"( 1.3.6.1.4.1.1466.344 NAME 'dcObject' SUP top AUXILIARY MUST dc )",
	"( 2.5.6.6 NAME 'person' SUP top STRUCTURAL MUST ( sn $ cn ) MAY ( userPassword $ description ) )",
	"( 2.5.6.7 NAME 'organizationalPerson' SUP person STRUCTURAL MAY ou )",
	"( 2.16.840.1.113730.3.2.2 NAME 'inetOrgPerson' SUP organizationalPerson STRUCTURAL MAY ( displayName $ givenName $ mail $ uid ) )",
	"( 1.3.6.1.1.1.2.0 NAME 'posixAccount' SUP top AUXILIARY MUST ( cn $ uid $ uidNumber $ gidNumber $ homeDirectory ) MAY ( userPassword $ loginShell $ gecos $ description ) )",
	"( 1.3.6.1.1.1.2.2 NAME 'posixGroup' SUP top AUXILIARY MUST gidNumber MAY ( userPassword $ memberUid $ description ) )",
	"( 2.5.6.9 NAME 'groupOfNames' SUP top STRUCTURAL MUST cn MAY ( member $ description ) )",
	"( 2.5.6.11 NAME 'applicationProcess' SUP top STRUCTURAL MUST cn MAY description )",
}

// attributeIndex finds an attribute by any of its names or its OID
var attributeIndex = func() map[string]*attributeType {
	index := map[string]*attributeType{}
	for i := range attributeTypes {
		index[attributeTypes[i].oid] = &attributeTypes[i]
		for _, name := range attributeTypes[i].names {
			index[strings.ToLower(name)] = &attributeTypes[i]
		}
	}
	return index
}()

func lookupAttribute(name string) *attributeType {
	return attributeIndex[strings.ToLower(name)]
}

// canonical is the one spelling of an attribute name used for comparing
func canonical(name string) string {
	if known := lookupAttribute(name); known != nil {
		return strings.ToLower(known.names[0])
	}
	return strings.ToLower(name)
}

// describe writes an attribute the way the subschema entry lists it
func (a *attributeType) describe() string {
	names := "'" + a.names[0] + "'"
	if len(a.names) > 1 {
		names = "( '" + strings.Join(a.names, "' '") + "' )"
	}
	kinds := map[syntax][2]string{
		syntaxText:    {"caseIgnoreMatch", "1.3.6.1.4.1.1466.115.121.1.15"},
		syntaxExact:   {"caseExactMatch", "1.3.6.1.4.1.1466.115.121.1.15"},
		syntaxInteger: {"integerMatch", "1.3.6.1.4.1.1466.115.121.1.27"},
		syntaxName:    {"distinguishedNameMatch", "1.3.6.1.4.1.1466.115.121.1.12"},
	}
	out := "( " + a.oid + " NAME " + names + " EQUALITY " + kinds[a.syntax][0] + " SYNTAX " + kinds[a.syntax][1]
	if a.single {
		out += " SINGLE-VALUE"
	}
	return out + " )"
}
