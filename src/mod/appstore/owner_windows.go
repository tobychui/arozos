package appstore

// folderOwner has no answer on Windows, where Docker runs in its own Linux and
// every container may write to a shared folder
func folderOwner(folder string) (int, int, bool) {
	return 0, 0, false
}
