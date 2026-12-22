# Changelog

All notable changes to this project will be documented in this file.

## [14.8.0] - 2026-12-22

Requires Foundry VTT 14.371 and D&D 5e 6.1.2 or newer.

### Added
- **Vehicles**: Vehicles can now give, receive, buy and sell items and money. Vehicles that belong to a player are listed as recipients; the GM also sees those with a token on the current scene.

### Changed
- **All or Nothing**: A transfer or undo is now saved in one go. If the system or another module prevents a part of it, nothing changes, so items and money can't get lost or doubled.
- **Coins in Containers**: Coins inside a bought or sold container aren't part of the deal anymore. They stay with the seller, and the dialog and the chat message say so. Before, a sold pouch took its coins with it.
- **Rounding**: Purchases are rounded up and sales rounded down to whole copper pieces, so selling cheap items one by one no longer brings more than selling them together.
- **Dialogs**: The button stays greyed out until all numbers are valid, so the dialog no longer closes and forgets what you entered.
- **Undo**: Undo is available for 30 days. After that, messages drop the item copies they kept for it, which keeps the chat log small.
- **Price Changes**: If a price changes while someone is asked for approval, nothing is bought or sold.

### Fixed
- **Buying without Small Change**: Buying e.g. 10 arrows for 5 sp failed with "can't afford" when the buyer only had gold, and could cost too much when they paid with platinum.
- **Sold Items**: Items sold by players with a GM online are now kept in the Sold Items compendium. Before, only the GM's own sales were.
- **Undo with Containers**: Undo no longer brings back things from a container that the recipient has already used or passed on, and can't happen twice after an error.
- **Waiting for the GM**: If the GM's connection drops, the player gets a message instead of waiting forever.
- **Whispered Messages**: A player who buys or sells for a group they don't own now also sees the message.
- **Tokens of the Same Creature**: Two tokens of the same creature can now trade with each other, and dropping an item onto a token gives it to that token.
- **Maximum Distance**: Large creatures standing next to each other no longer count as too far apart.
- **Buying Containers**: Players now see "Buy…" on a container without a price of its own when its contents have one.

## [14.7.2] - 2026-12-06

- French translation: 12 more strings reviewed by Kameleau, including listed prices and the offer countdown. Thank you!

## [14.7.1] - 2026-11-30

- Verified with Foundry 14.371. Nothing else changes.

## [14.7.0] - 2026-11-30

- French translation: The module is now available in French, reviewed by Kameleau. Thank you!

## [14.6.0] - 2026-11-28

### Added
- **Hand Out by Dropping (GM)**: The GM can drag an item from the Items sidebar, a compendium or the compendium browser onto any token, including NPCs, to hand out a copy.
- **Item Details in Requests**: When you're asked to accept an item or approve a transfer, you can unfold the item's description before you answer. Unidentified items show only their unidentified description. A countdown shows how long the request stays open.
- **Listed Price in Dialogs**: The buy and sell dialogs show the item's listed price and what it is for, e.g. "Listed price: 1 gp for 20". If it's unknown how many items the price is for, the dialog says it is taken as the price of one, so the GM can correct it.
- **Notifications with Chat Messages Off**: With chat messages turned off, the other players of a character also get a notification when it receives an item or money, or when something is bought from it.

### Changed
- **Custom Sale Prices for Groups**: A player selling an item of a group they don't own (for example the party's loot) needs the GM's approval for a custom price above the full price. Before, any amount could be put into the party's funds this way.
- **Remembered Prices**: Items bought or handed out from the Items sidebar or a compendium remember how many items their price is for, so they keep the right price later, even if the compendium is no longer available.
- **Choosing a Recipient**: The Give, Take, Buy and money buttons stay greyed out until a recipient is chosen, so the dialog no longer closes without one. Taking and buying preselect your own character.
- **Quantity**: The give, take and sell dialogs now start at 1 for stacks instead of the whole stack.
- **Waiting for an Answer**: The "Waiting for … to accept" notification stays on screen until the answer arrives.
- **Party Transfers Through the GM**: When a GM is online, giving to and taking from a group always goes through the GM, even if you own the group, so two players can't take the last item at the same moment.
- **Undo with Change**: Undo now also works when the money was broken into other coins in the meantime, as long as the character still has enough in total.

### Fixed
- **GM Signed in Twice**: If the GM was connected in two browser tabs or on two computers, every request was carried out twice, which could duplicate items, money and chat messages. Requests now run only once, and an approval request shows in every tab and closes in all of them once answered.
- **Failed Transfers**: If a transfer fails partway, everything that already changed is put back, so nobody ends up with an item or money twice.

## [14.5.0] - 2026-11-14

### Changed
- **Without a GM Online**: Players can now sell items from characters and groups they own, and buy copies of items from the Items sidebar and compendiums for them, while no GM is online. Without a GM, a sold item is only kept in the Sold Items compendium if the GM has given players owner access to it. Otherwise the chat message just names the item. In the GM approval mode, these still wait for a GM. Giving and taking between characters a player owns already worked without a GM.

## [14.4.0] - 2026-11-13

### Added
- **Buying**: Right-click an item and choose "Buy…" to buy it for its price. Players can buy from any character, NPC or group whose sheet they can see (including other players' characters, who have to agree first), and copies of items from the Items sidebar, compendiums and the compendium browser. The buyer can be one of their characters or a group they belong to. Prices follow D&D 5e: Arrows listed at 1 gp for 20 cost 0.05 gp each. Unidentified items can't be bought by players. The money goes to the seller, change is made automatically, and a chat message tells the table who bought what for how much. A new setting controls where players can buy from.
- **Buying for the GM**: The GM can use "Buy…" on any item to run a sale between any two actors, change the price, and sell items that have no price.
- **Compendium Browser**: "Give to…" (GM) and "Buy…" now also work in D&D 5e's compendium browser.
- **Selling**: "Sell…" in the item menu of character and group sheets sells an item for half price, full price or a custom price. Half price is the default; gemstones, art objects, trade goods and treasure default to full price. The seller gets the money, and the item is kept in a new "Sold Items" world compendium, in a folder per seller. Players can't sell unidentified items. A new setting turns selling on or off for players.
- **Undo**: The GM gets an undo button on every transfer message. It puts items and money back where they came from, including refunds for purchases, and strikes the message through. It refuses if the item was used or passed on, or the money spent, in the meantime.

### Changed
- **Approval**: The GM approval mode now also covers purchases and sales.

## [14.3.0] - 2026-11-12

### Added
- **More Groups to Give To**: Besides the primary party, players can now give items and money to any other group one of their characters belongs to. Players don't see groups none of their characters are in.
- **Groups for the GM**: Every "Give to…" list the GM opens now includes all group actors in the world: handing out items from the Items sidebar or a compendium, giving items from any inventory (including from one group to another), dropping an item onto a group's token, and Give Money.

## [14.2.1] - 2026-11-12

### Changed
- **Compatibility**: Verified with D&D 5e 6.1. Nothing changes in how the module works.

## [14.2.0] - 2026-11-10

### Added
- **Hand Out Items**: GMs can right-click a physical item in the Items sidebar or in a compendium and choose "Give to…" to give a copy to the party, a party member or any player character, with a quantity of their choice.

## [14.1.0] - 2026-11-10

### Added
- **Nik's Tiny Change Logs**: Transfers no longer show up a second time as "added" and "deleted" lines in Tiny Change Logs (needs Tiny Change Logs 14.19.0 or newer).

### Changed
- **Chat Messages**: The GM now posts every transfer message, also when a player hands something between two of their own characters, so players can't edit or delete them.

### Fixed
- **Chat Messages**: Transfer messages show the giving character's name in the header again, instead of the GM's name, when that character has a token on the scene.

## [14.0.0] - 2026-11-10

### Added
- **Give Items**: Right-click an item in your inventory and choose "Give to…", or drag it onto another character's token. Pick who gets it and, for stacks, how many. You don't need to own the other character. Items arrive unequipped, containers go with their contents, consumables and loot stack onto the same item, and unidentified items stay unidentified.
- **Give Money**: "Give Money" in the sheet's header menu hands coins to another character or to the party.
- **Take from the Party**: Players who can see the party's group actor can take items ("Take…" in the item menu, or drag onto your token) and money ("Take Money" in the header menu) into their own character.
- **Approval**: Transfers happen right away by default. The GM can instead let the recipient's player accept or decline, or approve every transfer themselves. Requests without an answer close after a minute.
- **Chat Messages**: Every transfer posts a short chat message with a link to the item. It can be whispered to the players involved and the GM, or turned off.
- **Table Rules**: Optional settings for who players can give to (party members or all player characters), a maximum distance between the two tokens, and what happens during combat (allow, remind about the object interaction, or block).
