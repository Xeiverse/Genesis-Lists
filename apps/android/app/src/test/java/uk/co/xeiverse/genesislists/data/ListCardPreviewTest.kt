package uk.co.xeiverse.genesislists.data

import org.junit.Assert.assertEquals
import org.junit.Test
import uk.co.xeiverse.genesislists.data.api.ListDto
import uk.co.xeiverse.genesislists.data.api.ListItemPreviewDto
import uk.co.xeiverse.genesislists.ui.screens.lists.ListCardUi

class ListCardPreviewTest {
    private fun list(
        itemCount: Int,
        checkedItemCount: Int = 0,
        previewItems: List<ListItemPreviewDto> = emptyList(),
    ) = ListDto(
        id = "l1",
        name = "Groceries",
        createdAt = "2026-01-01T00:00:00.000Z",
        updatedAt = "2026-01-01T00:00:00.000Z",
        previewItems = previewItems,
        itemCount = itemCount,
        checkedItemCount = checkedItemCount,
    )

    private fun item(n: Int, checked: Boolean = false) =
        ListItemPreviewDto(id = "i$n", text = "Item $n", checked = checked)

    @Test
    fun moreCount_excludesTickedItems() {
        val preview = ListCardUi.preview(
            list(itemCount = 12, checkedItemCount = 2, previewItems = (0 until 8).map { item(it) }),
        )
        assertEquals(8, preview.items.size)
        assertEquals(2, preview.moreCount)
        assertEquals(2, preview.tickedCount)
    }

    @Test
    fun fullyTicked_showsOnlyTickedCount() {
        val preview = ListCardUi.preview(list(itemCount = 3, checkedItemCount = 3))
        assertEquals(ListCardUi.Preview(emptyList(), moreCount = 0, tickedCount = 3), preview)
    }

    @Test
    fun emptyList_showsNothing() {
        assertEquals(
            ListCardUi.Preview(emptyList(), moreCount = 0, tickedCount = 0),
            ListCardUi.preview(list(itemCount = 0)),
        )
    }

    @Test
    fun olderServer_leavesTickedItemsOutAndCountsThemAsMore() {
        // Up to 0.5.0: ticked items in previewItems, no checkedItemCount.
        val preview = ListCardUi.preview(
            list(
                itemCount = 10,
                previewItems = (0 until 8).map { item(it, checked = it == 0 || it == 2) },
            ),
        )
        assertEquals(listOf("i1", "i3", "i4", "i5", "i6", "i7"), preview.items.map { it.id })
        assertEquals(4, preview.moreCount)
        assertEquals(0, preview.tickedCount)
    }
}
